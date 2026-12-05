export type ScheduledPayroll = {
  id: number;
  payDay: number;
  reserve?: bigint;
  stage: "awaiting" | "completed" | "cancelled";
};

export type PayrollDispatcher = (payroll: ScheduledPayroll) => Promise<void>;

export class PayrollCron {
  private timer: NodeJS.Timeout | undefined;
  private scanning = false;

  constructor(
    private readonly getPayrolls: () => ScheduledPayroll[] | Promise<ScheduledPayroll[]>,
    private readonly dispatch: PayrollDispatcher,
    private readonly intervalMs = 60_000,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.scan().catch((error: unknown) => {
      console.error("Payroll scan failed", error);
    });
    this.timer = setInterval(() => {
      void this.scan().catch((error: unknown) => {
        console.error("Payroll scan failed", error);
      });
    }, this.intervalMs);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async scan(): Promise<number> {
    if (this.scanning) return 0;
    this.scanning = true;
    try {
      return await this.runScan();
    } finally {
      this.scanning = false;
    }
  }

  private async runScan(): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    const payrolls = await this.getPayrolls();
    const due = payrolls.filter(
      (payroll) => payroll.stage === "awaiting" && payroll.payDay <= now,
    );
    for (const payroll of due) await this.dispatch(payroll);
    return due.length;
  }
}
