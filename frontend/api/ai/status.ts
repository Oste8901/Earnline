export const config = {
  runtime: "nodejs",
};

type Req = { method?: string };
type Res = { status(code: number): Res; json(body: unknown): void };

export default function handler(_req: Req, res: Res) {
  res.status(200).json({
    configured: Boolean(process.env.AI_API_KEY?.trim()),
    model: process.env.AI_MODEL?.trim() || "gpt-4o-mini",
    capabilities: ["advisory-payroll-review", "natural-language-payroll-drafting"],
    canSignTransactions: false,
  });
}
