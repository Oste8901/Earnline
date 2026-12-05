import { useEffect, useMemo, useState } from "react";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  custom,
} from "viem";

type Worker = {
  wallet: string;
  amount: string;
};

type AgentEvidence = {
  payrollId: number;
  transactionHash: string;
  blockNumber: string;
} | null;

type AiPayrollReview = {
  model: string;
  reviewedAt: string;
  recommendation: "ready_for_employer_review" | "needs_attention";
  summary: string;
  concerns: string[];
  suggestions: string[];
  limitations: string[];
};

const qday = defineChain({
  id: 44_005,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [import.meta.env.VITE_QDAY_RPC_URL || "https://rpc-test.qday.info"] } },
  blockExplorers: {
    default: {
      name: "QDay Explorer",
      url: import.meta.env.VITE_QDAY_EXPLORER_URL || "https://explorer-test.qday.info",
    },
  },
});

const tokenAbi = parseAbi([
  "function approve(address spender,uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
]);
const vaultAbi = parseAbi([
  "function schedulePayroll(uint64 payDay,(address wallet,uint128 amount)[] workers) returns (uint256 payrollId)",
]);
const tokenDecimals = Number(import.meta.env.VITE_QDAY_TUSD8_DECIMALS ?? 6);

export default function App() {
  const [payDay, setPayDay] = useState("");
  const [csv, setCsv] = useState("");
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [status, setStatus] = useState("Draft");
  const [account, setAccount] = useState("");
  const [transactionHash, setTransactionHash] = useState("");
  const [working, setWorking] = useState(false);
  const [agentEvidence, setAgentEvidence] = useState<AgentEvidence>(null);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [aiStatus, setAiStatus] = useState("Checking AI assistant configuration");
  const [aiConsent, setAiConsent] = useState(false);
  const [aiReview, setAiReview] = useState<AiPayrollReview | null>(null);

  useEffect(() => {
    let active = true;
    const refreshEvidence = async () => {
      try {
        const response = await fetch("/api/evidence");
        if (!response.ok) throw new Error(`Evidence request failed: ${response.status}`);
        const data = (await response.json()) as { lastExecution: AgentEvidence };
        if (active) setAgentEvidence(data.lastExecution);
      } catch (error) {
        if (active) {
          setStatus(error instanceof Error ? `Agent evidence unavailable: ${error.message}` : "Agent evidence unavailable");
        }
      }
    };

    void refreshEvidence();
    void fetch("/api/ai/status")
      .then(async (response) => {
        if (!response.ok) throw new Error(`AI status request failed: ${response.status}`);
        const data = (await response.json()) as { configured: boolean; model: string };
        if (active) {
          setAiConfigured(data.configured);
          setAiStatus(data.configured ? `Configured model: ${data.model}` : "Configure AI_API_KEY in agent/.env to enable review");
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setAiConfigured(false);
          setAiStatus(error instanceof Error ? error.message : "AI status unavailable");
        }
      });
    const timer = window.setInterval(() => void refreshEvidence(), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const reserve = useMemo(
    () => workers.reduce((total, worker) => total + BigInt(worker.amount), 0n),
    [workers],
  );

  async function connectWallet() {
    if (!window.ethereum) throw new Error("Install a QDay-compatible wallet such as MetaMask");
    const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
    if (!accounts?.[0]) throw new Error("Wallet did not return an account");

    try {
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0xabe5" }],
      });
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== 4902) {
        throw error;
      }
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0xabe5",
            chainName: "QDay Aevum Testnet",
            nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
            rpcUrls: [import.meta.env.VITE_QDAY_RPC_URL || "https://rpc-test.qday.info"],
            blockExplorerUrls: [
              import.meta.env.VITE_QDAY_EXPLORER_URL || "https://explorer-test.qday.info",
            ],
          },
        ],
      });
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0xabe5" }],
      });
    }

    setAccount(getAddress(accounts[0]));
    setStatus("QDay wallet connected");
  }

  async function prepareRecipients() {
    const response = await fetch("/api/recipients/csv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ csv }),
    });
    if (!response.ok) throw new Error("Recipient preparation failed");
    const data = await response.json();
    setWorkers(
      data.recipients.map((recipient: { wallet: string; amount: string }) => ({
        wallet: recipient.wallet,
        amount: recipient.amount,
      })),
    );
    setAiReview(null);
    setStatus("Recipients ready");
  }

  async function reviewPayroll() {
    if (workers.length === 0) throw new Error("Prepare recipients before requesting an AI review");
    if (!payDay) throw new Error("Choose a payday before requesting an AI review");
    if (!aiConsent) throw new Error("Confirm the AI data-sharing notice before requesting a review");

    const payDaySeconds = Math.floor(new Date(payDay).getTime() / 1000);
    const response = await fetch("/api/ai/payroll-review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workers, payDaySeconds }),
    });
    const data = (await response.json()) as AiPayrollReview | { error: string };
    if (!response.ok) {
      throw new Error("error" in data ? data.error : "AI payroll review failed");
    }
    setAiReview(data as AiPayrollReview);
    setStatus("AI payroll review ready — employer approval still required");
  }

  async function schedulePayroll() {
    if (!window.ethereum) throw new Error("Connect a QDay-compatible wallet first");
    const tokenAddress = import.meta.env.VITE_QDAY_TUSD8_ADDRESS;
    const vaultAddress = import.meta.env.VITE_QDAY_VAULT_ADDRESS;
    if (!tokenAddress || !vaultAddress) {
      throw new Error("Set VITE_QDAY_TUSD8_ADDRESS and VITE_QDAY_VAULT_ADDRESS in frontend/.env");
    }
    if (!account) throw new Error("Connect your wallet first");
    if (!payDay || BigInt(Math.floor(new Date(payDay).getTime() / 1000)) <= BigInt(Math.floor(Date.now() / 1000))) {
      throw new Error("Choose a future payday");
    }
    if (workers.length === 0) throw new Error("Prepare at least one recipient first");
    if (reserve > (1n << 128n) - 1n) throw new Error("Payroll reserve exceeds the contract limit");

    const token = getAddress(tokenAddress);
    const vault = getAddress(vaultAddress);
    const walletClient = createWalletClient({
      account: getAddress(account),
      chain: qday,
      transport: custom(window.ethereum),
    });
    const publicClient = createPublicClient({
      chain: qday,
      transport: http(import.meta.env.VITE_QDAY_RPC_URL || "https://rpc-test.qday.info"),
    });
    const decimals = await publicClient.readContract({
      address: token,
      abi: tokenAbi,
      functionName: "decimals",
    });
    if (Number(decimals) !== tokenDecimals) {
      throw new Error(`Configured token decimals (${tokenDecimals}) do not match token (${decimals})`);
    }

    setWorking(true);
    setStatus("Approving tUSD8");
    const approvalHash = await walletClient.writeContract({
      address: token,
      abi: tokenAbi,
      functionName: "approve",
      args: [vault, reserve],
    });
    await publicClient.waitForTransactionReceipt({ hash: approvalHash });

    setStatus("Submitting payroll");
    const scheduleHash = await walletClient.writeContract({
      address: vault,
      abi: vaultAbi,
      functionName: "schedulePayroll",
      args: [
        BigInt(Math.floor(new Date(payDay).getTime() / 1000)),
        workers.map((worker) => ({
          wallet: getAddress(worker.wallet),
          amount: BigInt(worker.amount),
        })),
      ],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: scheduleHash });
    if (receipt.status !== "success") throw new Error(`Payroll transaction reverted: ${scheduleHash}`);
    setTransactionHash(scheduleHash);
    setStatus("Payroll scheduled on QDay");
    setWorking(false);
  }

  return (
    <main>
      <section className="hero">
        <div>
          <p className="eyebrow">EARNLINE / PAYROLL WORKSPACE</p>
          <h1>Give payday a better runway.</h1>
          <p>Fund a payroll reserve, prepare recipients, and track every delivery stage.</p>
        </div>
        <div className="status-card">
          <span>Status</span>
          <strong>{status}</strong>
          {account && <code>{account}</code>}
        </div>
      </section>

      <section className="panel">
        <label>
          Payday
          <input
            type="datetime-local"
            value={payDay}
            onChange={(event) => {
              setPayDay(event.target.value);
              setAiReview(null);
            }}
          />
        </label>

        <label>
          Recipient CSV
          <textarea
            value={csv}
            onChange={(event) => {
              setCsv(event.target.value);
              setAiReview(null);
            }}
            placeholder={"wallet,amount\nvitalik.eth,5000\n0x0000000000000000000000000000000000000001,3000"}
          />
        </label>

        <button
          type="button"
          disabled={working}
          onClick={() => {
            setWorking(true);
            void prepareRecipients()
              .catch((error: unknown) => setStatus(error instanceof Error ? error.message : "Preparation failed"))
              .finally(() => setWorking(false));
          }}
        >
          Prepare recipients
        </button>
        <button
          type="button"
          disabled={working}
          onClick={() => {
            setWorking(true);
            void connectWallet()
              .catch((error: unknown) => setStatus(error instanceof Error ? error.message : "Wallet connection failed"))
              .finally(() => setWorking(false));
          }}
        >
          {account ? "Connected to QDay" : "Connect QDay wallet"}
        </button>
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2>QDay agent receipt</h2>
          <strong>{agentEvidence ? "Confirmed" : "Waiting for agent execution"}</strong>
        </div>
        {agentEvidence ? (
          <>
            <p>
              Payroll #{agentEvidence.payrollId} · block {agentEvidence.blockNumber}
            </p>
            <a
              href={`${qday.blockExplorers.default.url}/tx/${agentEvidence.transactionHash}`}
              target="_blank"
              rel="noreferrer"
            >
              View agent dispatch transaction
            </a>
          </>
        ) : (
          <p className="empty">
            When the configured QDay agent dispatches a due payroll, its confirmed transaction will appear here.
          </p>
        )}
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2>Worker allocation</h2>
          <strong>{formatUnits(reserve, tokenDecimals)} tUSD8</strong>
        </div>
        {workers.length === 0 ? (
          <p className="empty">No recipients prepared yet.</p>
        ) : (
          <div className="workers">
            {workers.map((worker, index) => (
              <article key={`${worker.wallet}-${index}`}>
                <code>{worker.wallet}</code>
                <strong>{formatUnits(BigInt(worker.amount), tokenDecimals)} tUSD8</strong>
              </article>
            ))}
          </div>
        )}
        <div className="ai-review">
          <div className="panel-heading">
            <h2>AI payroll review</h2>
            <strong>{aiReview?.recommendation === "needs_attention" ? "Needs attention" : aiReview ? "Advisory ready" : aiStatus}</strong>
          </div>
          <p>
            The configured AI provider receives the payday, total, worker count, smallest/largest allocation,
            and duplicate-recipient count. Worker addresses and names are not sent to the provider.
            The review is advisory only: it cannot authorize or submit a transaction.
          </p>
          <label className="consent">
            <input
              type="checkbox"
              checked={aiConsent}
              onChange={(event) => setAiConsent(event.target.checked)}
            />
            I understand payroll amount metrics and the payday will be sent to the configured AI provider.
          </label>
          <button
            type="button"
            disabled={!aiConfigured || !aiConsent || workers.length === 0 || !payDay || working}
            onClick={() => {
              setWorking(true);
              void reviewPayroll()
                .catch((error: unknown) => setStatus(error instanceof Error ? error.message : "AI review failed"))
                .finally(() => setWorking(false));
            }}
          >
            {working ? "Reviewing…" : "Review payroll with AI"}
          </button>
          {aiReview && (
            <div className="ai-result" aria-live="polite">
              <p>{aiReview.summary}</p>
              {aiReview.concerns.length > 0 && (
                <>
                  <strong>Concerns</strong>
                  <ul>{aiReview.concerns.map((concern, index) => <li key={index}>{concern}</li>)}</ul>
                </>
              )}
              {aiReview.suggestions.length > 0 && (
                <>
                  <strong>Suggestions</strong>
                  <ul>{aiReview.suggestions.map((suggestion, index) => <li key={index}>{suggestion}</li>)}</ul>
                </>
              )}
              {aiReview.limitations.map((limitation, index) => <p className="notice" key={index}>{limitation}</p>)}
            </div>
          )}
        </div>
        <button
          type="button"
          disabled={workers.length === 0 || !payDay || !account || working}
          onClick={() => {
            void schedulePayroll().catch((error: unknown) => {
              setStatus(error instanceof Error ? error.message : "Could not schedule payroll");
              setWorking(false);
            });
          }}
        >
          {working ? "Working…" : "Approve and schedule"}
        </button>
        {transactionHash && (
          <a
            href={`${qday.blockExplorers.default.url}/tx/${transactionHash}`}
            target="_blank"
            rel="noreferrer"
          >
            View scheduled transaction
          </a>
        )}
      </section>
    </main>
  );
}
