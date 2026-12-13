// Live fault test: sends sequential requests at a broken provider and prints per-request latency.
// Break the provider first (e.g. invalid GROQ_API_KEY), restart the API, then run:
//   TOKEN=<jwt> pnpm exec tsx packages/api/scripts/fault-test.ts
// Expect slow upstream failures until the breaker opens, then fast PROVIDER_CIRCUIT_OPEN rejections.

const url = process.env.GATEWAY_URL ?? "http://localhost:3000";
const token = process.env.TOKEN;
const provider = process.env.PROVIDER ?? "groq";
const model = process.env.MODEL ?? "openai/gpt-oss-20b";
const total = Number(process.env.REQUESTS ?? 10);

async function main() {
  if (!token) throw new Error("Set TOKEN (mint one with packages/api/scripts/dev-token.ts)");

  const upstream: number[] = [];
  const fastFail: number[] = [];
  for (let i = 1; i <= total; i++) {
    const start = performance.now();
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider, model, messages: [{ role: "user", content: "ping" }] }),
    });
    const body = (await res.json()) as { code?: string };
    const ms = performance.now() - start;
    (body.code === "PROVIDER_CIRCUIT_OPEN" ? fastFail : upstream).push(ms);
    console.log(`#${i}  ${res.status}  ${body.code ?? "OK"}  ${ms.toFixed(0)} ms`);
  }

  const avg = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(0) : "n/a");
  console.log(`\nupstream failures: ${upstream.length} req, avg ${avg(upstream)} ms`);
  console.log(`breaker fast-fail: ${fastFail.length} req, avg ${avg(fastFail)} ms`);
}

main().catch((e) => { console.error(e); process.exit(1); });
