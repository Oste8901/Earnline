import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  formatEther,
  formatUnits,
  getAddress,
  isAddress,
  parseUnits,
  type Address,
} from "viem";
import {
  QDAY_CHAIN_HEX,
  addressUrl,
  apiBase,
  configuredTokenAddress,
  configuredVaultAddress,
  getWalletClient,
  loadAllPayrolls,
  loadScheduledForDay,
  loadVaultSummary,
  loadWalletBalances,
  publicClient,
  qdayExplorerUrl,
  qdayRpcUrl,
  shortAddress,
  tokenAbi,
  tokenDecimals,
  txUrl,
  vaultAbi,
  type AgentEvidenceItem,
  type AiPayrollReview,
  type OnChainPayroll,
  type VaultSummary,
  type WalletBalances,
} from "./contracts";

type TabId = "copilot" | "schedule" | "payrolls" | "agent" | "admin";
type PayrollFilter = "all" | "awaiting" | "due" | "completed" | "cancelled";

type DraftRow = {
  id: string;
  wallet: string;
  amount: string;
  label?: string;
};

type PreparedWorker = {
  wallet: Address;
  amount: string;
  label?: string;
};

type ChatEntry = {
  id: string;
  role: "user" | "assistant";
  content: string;
  changesSummary?: string[];
  warnings?: string[];
  model?: string;
};

type PayrollChatResponse = {
  model: string;
  reply: string;
  payDayIso: string | null;
  payDaySeconds: number | null;
  workers: {
    inputWallet: string;
    wallet: string | null;
    amountHuman: string;
    amountBaseUnits: string | null;
    label?: string;
    error?: string;
  }[];
  totalHuman: string;
  totalBaseUnits: string;
  changesSummary: string[];
  warnings: string[];
  readyToSchedule: boolean;
  canSignTransactions: false;
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function makeRow(wallet = "", amount = "", label?: string): DraftRow {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    wallet,
    amount,
    ...(label ? { label } : {}),
  };
}

function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatToken(amount: bigint, decimals = tokenDecimals): string {
  const num = Number(formatUnits(amount, decimals));
  if (Number.isFinite(num)) {
    return num.toLocaleString(undefined, { maximumFractionDigits: Math.min(decimals, 4) });
  }
  return formatUnits(amount, decimals);
}

function formatCountdown(payDaySeconds: number, nowSeconds: number): string {
  const diff = payDaySeconds - nowSeconds;
  if (diff <= 0) {
    const ago = Math.abs(diff);
    if (ago < 60) return "Due just now";
    if (ago < 3600) return `Due ${Math.floor(ago / 60)}m ago`;
    if (ago < 86_400) return `Due ${Math.floor(ago / 3600)}h ago`;
    return `Due ${Math.floor(ago / 86_400)}d ago`;
  }
  if (diff < 60) return `In ${diff}s`;
  if (diff < 3600) return `In ${Math.floor(diff / 60)}m`;
  if (diff < 86_400) return `In ${Math.floor(diff / 3600)}h ${Math.floor((diff % 3600) / 60)}m`;
  return `In ${Math.floor(diff / 86_400)}d ${Math.floor((diff % 86_400) / 3600)}h`;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>("copilot");
  const [account, setAccount] = useState<Address | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    tone: "info" | "success" | "error";
    text: string;
    txHash?: string;
  } | null>(null);
  const [working, setWorking] = useState(false);
  const [nowSeconds, setNowSeconds] = useState(() => Math.floor(Date.now() / 1000));

  // On-chain state
  const [vault, setVault] = useState<VaultSummary | null>(null);
  const [balances, setBalances] = useState<WalletBalances | null>(null);
  const [payrolls, setPayrolls] = useState<OnChainPayroll[]>([]);
  const [loadingChain, setLoadingChain] = useState(false);

  // Schedule form state
  const [payDay, setPayDay] = useState(() => toDatetimeLocalValue(new Date(Date.now() + 15 * 60_000)));
  const [inputMode, setInputMode] = useState<"builder" | "csv">("builder");
  const [rows, setRows] = useState<DraftRow[]>([makeRow("", "")]);
  const [csv, setCsv] = useState("");
  const [workers, setWorkers] = useState<PreparedWorker[]>([]);
  const [dayAlreadyScheduled, setDayAlreadyScheduled] = useState<bigint>(0n);

  // AI Payroll Copilot chat state
  const [chatMessages, setChatMessages] = useState<ChatEntry[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatMessages, chatSending]);

  // Agent & AI state
  const [agentOnline, setAgentOnline] = useState(false);
  const [agentEnabled, setAgentEnabled] = useState(false);
  const [executions, setExecutions] = useState<AgentEvidenceItem[]>([]);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [aiStatus, setAiStatus] = useState("Checking AI assistant…");
  const [aiConsent, setAiConsent] = useState(false);
  const [aiReview, setAiReview] = useState<AiPayrollReview | null>(null);

  // Payrolls explorer state
  const [filter, setFilter] = useState<PayrollFilter>("all");
  const [mineOnly, setMineOnly] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});

  // Admin form state
  const [newMaxPayroll, setNewMaxPayroll] = useState("");
  const [newDailyLimit, setNewDailyLimit] = useState("");
  const [newDispatcher, setNewDispatcher] = useState("");
  const [newController, setNewController] = useState("");

  const activeDecimals = vault?.tokenDecimals ?? tokenDecimals;
  const tokenSymbol = vault?.tokenSymbol ?? "tUSD8";

  const refreshChainData = useCallback(async (walletAddress?: Address | null) => {
    setLoadingChain(true);
    try {
      const [summary, list] = await Promise.all([loadVaultSummary(), loadAllPayrolls(50)]);
      setVault(summary);
      setPayrolls(list);
      const target = walletAddress === undefined ? account : walletAddress;
      if (target) {
        const walletBal = await loadWalletBalances(target);
        setBalances(walletBal);
      } else {
        setBalances(null);
      }
    } catch (error) {
      setStatusMessage({
        tone: "error",
        text: error instanceof Error ? `Chain sync error: ${error.message}` : "Could not read QDay vault state",
      });
    } finally {
      setLoadingChain(false);
    }
  }, [account]);

  const refreshAgentData = useCallback(async () => {
    try {
      const [evRes, aiRes] = await Promise.all([
        fetch(`${apiBase}/evidence`),
        fetch(`${apiBase}/ai/status`),
      ]);
      if (evRes.ok) {
        const evData = (await evRes.json()) as {
          qdayAgentEnabled?: boolean;
          lastExecution: AgentEvidenceItem | null;
          executions?: AgentEvidenceItem[];
        };
        setAgentOnline(true);
        setAgentEnabled(Boolean(evData.qdayAgentEnabled));
        const list = Array.isArray(evData.executions)
          ? evData.executions
          : evData.lastExecution
            ? [evData.lastExecution]
            : [];
        setExecutions(list);
      } else {
        setAgentOnline(false);
      }
      if (aiRes.ok) {
        const aiData = (await aiRes.json()) as { configured: boolean; model: string };
        setAiConfigured(aiData.configured);
        setAiStatus(
          aiData.configured
            ? `Model ready: ${aiData.model}`
            : "Set AI_API_KEY in agent/.env to enable advisory review",
        );
      }
    } catch {
      setAgentOnline(false);
      setAiConfigured(false);
      setAiStatus("Agent offline (start agent on port 3001)");
    }
  }, []);

  // Tick clock for live countdowns
  useEffect(() => {
    const id = window.setInterval(() => setNowSeconds(Math.floor(Date.now() / 1000)), 10_000);
    return () => window.clearInterval(id);
  }, []);

  // Initial load + periodic polling
  useEffect(() => {
    void refreshChainData(account);
    void refreshAgentData();
    const timer = window.setInterval(() => {
      void refreshAgentData();
      void refreshChainData(account);
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [account, refreshAgentData, refreshChainData]);

  // Listen to MetaMask account / chain switches
  useEffect(() => {
    const eth = window.ethereum;
    if (!eth?.on) return;
    const handleAccounts = (accounts: unknown) => {
      if (Array.isArray(accounts) && typeof accounts[0] === "string" && isAddress(accounts[0])) {
        const next = getAddress(accounts[0]);
        setAccount(next);
        void refreshChainData(next);
      } else {
        setAccount(null);
        setBalances(null);
      }
    };
    const handleChain = () => {
      void refreshChainData(account);
    };
    eth.on("accountsChanged", handleAccounts);
    eth.on("chainChanged", handleChain);
    return () => {
      eth.removeListener?.("accountsChanged", handleAccounts);
      eth.removeListener?.("chainChanged", handleChain);
    };
  }, [account, refreshChainData]);

  // Load scheduledForDay whenever payDay changes
  useEffect(() => {
    const ms = new Date(payDay).getTime();
    if (!Number.isFinite(ms)) {
      setDayAlreadyScheduled(0n);
      return;
    }
    void loadScheduledForDay(Math.floor(ms / 1000))
      .then(setDayAlreadyScheduled)
      .catch(() => setDayAlreadyScheduled(0n));
  }, [payDay, payrolls.length]);

  const isOwner = Boolean(account && vault && account.toLowerCase() === vault.owner.toLowerCase());
  const isPendingOwner = Boolean(
    account && vault && vault.pendingOwner !== ZERO_ADDRESS && account.toLowerCase() === vault.pendingOwner.toLowerCase(),
  );
  const isDispatcher = Boolean(account && vault && account.toLowerCase() === vault.dispatcher.toLowerCase());

  const reserve = useMemo(
    () => workers.reduce((total, w) => total + BigInt(w.amount), 0n),
    [workers],
  );

  const evidenceByPayrollId = useMemo(() => {
    const map = new Map<number, AgentEvidenceItem>();
    for (const item of executions) {
      if (!map.has(item.payrollId)) map.set(item.payrollId, item);
    }
    return map;
  }, [executions]);

  const metrics = useMemo(() => {
    let awaitingReserve = 0n;
    let completedVolume = 0n;
    let dueCount = 0;
    for (const p of payrolls) {
      if (p.stage === "Awaiting") {
        awaitingReserve += p.reserve;
        if (p.payDay <= nowSeconds) dueCount++;
      } else if (p.stage === "Completed") {
        completedVolume += p.reserve;
      }
    }
    return { awaitingReserve, completedVolume, dueCount };
  }, [payrolls, nowSeconds]);

  const preflight = useMemo(() => {
    const issues: string[] = [];
    const warnings: string[] = [];
    const payDayMs = new Date(payDay).getTime();
    const payDaySec = Number.isFinite(payDayMs) ? Math.floor(payDayMs / 1000) : 0;

    if (!payDay || !Number.isFinite(payDayMs) || payDaySec <= nowSeconds) {
      issues.push("Payday must be in the future.");
    }
    if (workers.length === 0) {
      issues.push("Prepare at least one valid recipient.");
    } else if (workers.length > 64) {
      issues.push("Maximum 64 recipients per payroll.");
    }
    const seen = new Set<string>();
    let duplicates = 0;
    for (const w of workers) {
      if (w.wallet.toLowerCase() === ZERO_ADDRESS) issues.push("Zero address is not allowed.");
      if (configuredVaultAddress && w.wallet.toLowerCase() === configuredVaultAddress.toLowerCase()) {
        issues.push("Vault address cannot be a recipient.");
      }
      const key = w.wallet.toLowerCase();
      if (seen.has(key)) duplicates++;
      seen.add(key);
    }
    if (duplicates > 0) warnings.push(`${duplicates} duplicate recipient address(es) detected.`);
    if (vault && reserve > vault.maxPayrollReserve) {
      issues.push(`Total exceeds per-payroll limit (${formatToken(vault.maxPayrollReserve, activeDecimals)} ${tokenSymbol}).`);
    }
    if (vault && dayAlreadyScheduled + reserve > vault.dailyPayrollLimit) {
      issues.push(
        `Day total exceeds daily cap (${formatToken(vault.dailyPayrollLimit, activeDecimals)} ${tokenSymbol}).`,
      );
    }
    if (balances && reserve > balances.tokenBalance) {
      issues.push(
        `Insufficient ${tokenSymbol} balance (have ${formatToken(balances.tokenBalance, activeDecimals)} ${tokenSymbol}).`,
      );
    }
    return { issues, warnings, payDaySec };
  }, [payDay, nowSeconds, workers, vault, reserve, dayAlreadyScheduled, balances, activeDecimals, tokenSymbol]);

  const filteredPayrolls = useMemo(() => {
    return payrolls.filter((p) => {
      if (mineOnly && account && p.employer.toLowerCase() !== account.toLowerCase()) return false;
      if (filter === "awaiting") return p.stage === "Awaiting" && p.payDay > nowSeconds;
      if (filter === "due") return p.stage === "Awaiting" && p.payDay <= nowSeconds;
      if (filter === "completed") return p.stage === "Completed";
      if (filter === "cancelled") return p.stage === "Cancelled";
      return true;
    });
  }, [payrolls, mineOnly, account, filter, nowSeconds]);

  async function ensureQdayNetwork() {
    if (!window.ethereum) throw new Error("Install a QDay-compatible wallet such as MetaMask");
    try {
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: QDAY_CHAIN_HEX }],
      });
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== 4902) {
        throw error;
      }
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: QDAY_CHAIN_HEX,
            chainName: "QDay Aevum Testnet",
            nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
            rpcUrls: [qdayRpcUrl],
            blockExplorerUrls: [qdayExplorerUrl],
          },
        ],
      });
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: QDAY_CHAIN_HEX }],
      });
    }
  }

  async function connectWallet() {
    setWorking(true);
    try {
      if (!window.ethereum) throw new Error("Install a QDay-compatible wallet such as MetaMask");
      const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
      if (!accounts?.[0]) throw new Error("Wallet did not return an account");
      await ensureQdayNetwork();
      const next = getAddress(accounts[0]);
      setAccount(next);
      setStatusMessage({ tone: "success", text: `Connected ${shortAddress(next)} on QDay Aevum Testnet` });
      await refreshChainData(next);
    } catch (error) {
      setStatusMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Wallet connection failed",
      });
    } finally {
      setWorking(false);
    }
  }

  async function prepareFromCsvText(csvContent: string) {
    const response = await fetch(`${apiBase}/recipients/csv`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ csv: csvContent }),
    });
    const data = (await response.json()) as {
      recipients?: { wallet: string; amount: string }[];
      error?: string;
    };
    if (!response.ok || !Array.isArray(data.recipients)) {
      throw new Error(data.error ?? "Recipient preparation failed");
    }
    const prepared: PreparedWorker[] = data.recipients.map((r) => ({
      wallet: getAddress(r.wallet),
      amount: r.amount,
    }));
    setWorkers(prepared);
    setRows(prepared.map((r) => makeRow(r.wallet, formatUnits(BigInt(r.amount), activeDecimals))));
    setAiReview(null);
    setStatusMessage({ tone: "success", text: `Prepared ${prepared.length} recipient(s)` });
  }

  async function prepareRecipients() {
    setWorking(true);
    try {
      if (inputMode === "csv") {
        await prepareFromCsvText(csv);
        return;
      }
      const nonEmpty = rows.filter((r) => r.wallet.trim() !== "" || r.amount.trim() !== "");
      if (nonEmpty.length === 0) throw new Error("Add at least one recipient row");
      const needsEns = nonEmpty.some((r) => r.wallet.trim().endsWith(".eth"));
      if (needsEns) {
        const builtCsv = ["wallet,amount", ...nonEmpty.map((r) => `${r.wallet.trim()},${r.amount.trim()}`)].join("\n");
        await prepareFromCsvText(builtCsv);
        return;
      }
      const prepared: PreparedWorker[] = nonEmpty.map((r, idx) => {
        const w = r.wallet.trim();
        if (!isAddress(w)) throw new Error(`Row ${idx + 1}: invalid wallet address`);
        const amt = parseUnits(r.amount.trim(), activeDecimals);
        if (amt <= 0n) throw new Error(`Row ${idx + 1}: amount must be positive`);
        return { wallet: getAddress(w), amount: amt.toString() };
      });
      setWorkers(prepared);
      setAiReview(null);
      setStatusMessage({ tone: "success", text: `Validated ${prepared.length} recipient(s)` });
    } catch (error) {
      setStatusMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Recipient preparation failed",
      });
    } finally {
      setWorking(false);
    }
  }

  function handleCsvFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      setCsv(content);
      setInputMode("csv");
      setAiReview(null);
      setStatusMessage({ tone: "info", text: `Loaded ${file.name}. Click "Validate & prepare" to parse.` });
    };
    reader.readAsText(file);
    event.target.value = "";
  }

  async function sendChatPrompt(overrideText?: string) {
    const text = (overrideText ?? chatInput).trim();
    if (!text || chatSending) return;

    const userEntry: ChatEntry = {
      id: `u-${Date.now()}`,
      role: "user",
      content: text,
    };
    const nextHistory = [...chatMessages, userEntry];
    setChatMessages(nextHistory);
    if (!overrideText) setChatInput("");
    setChatSending(true);

    try {
      const payDayMs = new Date(payDay).getTime();
      const currentDraftWorkers =
        workers.length > 0
          ? workers.map((w) => ({
              wallet: w.wallet,
              amount: formatUnits(BigInt(w.amount), activeDecimals),
              ...(w.label ? { label: w.label } : {}),
            }))
          : rows
              .filter((r) => r.wallet.trim() || r.amount.trim())
              .map((r) => ({
                wallet: r.wallet.trim(),
                amount: r.amount.trim(),
                ...(r.label ? { label: r.label } : {}),
              }));

      const apiMessages = nextHistory
        .filter((m) => m.id !== "welcome")
        .map((m) => ({ role: m.role, content: m.content }));

      const response = await fetch(`${apiBase}/ai/payroll-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: apiMessages,
          currentDraft: {
            payDayIso: Number.isFinite(payDayMs) ? new Date(payDayMs).toISOString() : null,
            workers: currentDraftWorkers,
          },
          nowIso: new Date().toISOString(),
        }),
      });

      const data = (await response.json()) as PayrollChatResponse | { error: string };
      if (!response.ok || "error" in data) {
        throw new Error("error" in data ? data.error : "AI Copilot request failed");
      }

      if (data.payDayIso && Number.isFinite(Date.parse(data.payDayIso))) {
        setPayDay(toDatetimeLocalValue(new Date(data.payDayIso)));
      }

      if (data.workers.length > 0) {
        setRows(
          data.workers.map((w) => makeRow(w.wallet ?? w.inputWallet, w.amountHuman, w.label)),
        );
        const validPrepared: PreparedWorker[] = data.workers
          .filter((w): w is typeof w & { wallet: string; amountBaseUnits: string } =>
            Boolean(w.wallet && w.amountBaseUnits && !w.error),
          )
          .map((w) => ({
            wallet: getAddress(w.wallet),
            amount: w.amountBaseUnits,
            ...(w.label ? { label: w.label } : {}),
          }));
        setWorkers(validPrepared);
      } else {
        setRows([makeRow("", "")]);
        setWorkers([]);
      }
      setAiReview(null);

      const workerWarnings = data.workers
        .filter((w) => w.error)
        .map((w) => `${w.label || w.inputWallet || "Recipient"}: ${w.error}`);
      const allWarnings = [...new Set([...data.warnings, ...workerWarnings])];

      setChatMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: data.reply,
          changesSummary: data.changesSummary,
          warnings: allWarnings,
          model: data.model,
        },
      ]);

      setStatusMessage({
        tone: data.readyToSchedule ? "success" : "info",
        text: data.readyToSchedule
          ? `AI drafted ${data.workers.length} recipient(s) (${data.totalHuman} ${tokenSymbol}) — review & sign in your wallet`
          : "AI updated your draft — check the warnings before signing",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "AI Copilot failed";
      setChatMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: "assistant",
          content: `Could not update draft: ${msg}`,
          warnings: [msg],
        },
      ]);
      setStatusMessage({ tone: "error", text: msg });
    } finally {
      setChatSending(false);
    }
  }

  async function reviewPayroll() {
    setWorking(true);
    try {
      if (workers.length === 0) throw new Error("Prepare recipients before requesting an AI review");
      if (!aiConsent) throw new Error("Confirm the AI data-sharing notice first");
      const response = await fetch(`${apiBase}/ai/payroll-review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workers, payDaySeconds: preflight.payDaySec }),
      });
      const data = (await response.json()) as AiPayrollReview | { error: string };
      if (!response.ok) throw new Error("error" in data ? data.error : "AI payroll review failed");
      setAiReview(data as AiPayrollReview);
      setStatusMessage({ tone: "success", text: "AI advisory review ready — employer approval still required" });
    } catch (error) {
      setStatusMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "AI review failed",
      });
    } finally {
      setWorking(false);
    }
  }

  async function schedulePayroll() {
    if (!account) {
      setStatusMessage({ tone: "error", text: "Connect your QDay wallet first" });
      return;
    }
    if (!configuredTokenAddress || !configuredVaultAddress) {
      setStatusMessage({ tone: "error", text: "Missing VITE_QDAY_TUSD8_ADDRESS or VITE_QDAY_VAULT_ADDRESS" });
      return;
    }
    if (preflight.issues.length > 0) {
      setStatusMessage({ tone: "error", text: preflight.issues[0] });
      return;
    }

    setWorking(true);
    try {
      await ensureQdayNetwork();
      const walletClient = getWalletClient(account);
      const decimals = await publicClient.readContract({
        address: configuredTokenAddress,
        abi: tokenAbi,
        functionName: "decimals",
      });
      if (Number(decimals) !== tokenDecimals) {
        throw new Error(`Configured decimals (${tokenDecimals}) do not match token (${decimals})`);
      }

      const currentAllowance = await publicClient.readContract({
        address: configuredTokenAddress,
        abi: tokenAbi,
        functionName: "allowance",
        args: [account, configuredVaultAddress],
      });

      if (currentAllowance < reserve) {
        setStatusMessage({ tone: "info", text: `Approving ${formatToken(reserve, activeDecimals)} ${tokenSymbol}…` });
        const approvalHash = await walletClient.writeContract({
          address: configuredTokenAddress,
          abi: tokenAbi,
          functionName: "approve",
          args: [configuredVaultAddress, reserve],
        });
        const approvalReceipt = await publicClient.waitForTransactionReceipt({ hash: approvalHash });
        if (approvalReceipt.status !== "success") {
          throw new Error(`Token approval reverted (${approvalHash})`);
        }
      }

      setStatusMessage({ tone: "info", text: "Confirm schedulePayroll in your wallet…" });
      const scheduleHash = await walletClient.writeContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "schedulePayroll",
        args: [
          BigInt(preflight.payDaySec),
          workers.map((w) => ({ wallet: w.wallet, amount: BigInt(w.amount) })),
        ],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: scheduleHash });
      if (receipt.status !== "success") throw new Error(`schedulePayroll reverted (${scheduleHash})`);

      setStatusMessage({
        tone: "success",
        text: "Payroll scheduled on QDay Aevum Testnet!",
        txHash: scheduleHash,
      });
      setWorkers([]);
      setRows([makeRow("", "")]);
      setCsv("");
      setAiReview(null);
      await refreshChainData(account);
      setActiveTab("payrolls");
    } catch (error) {
      setStatusMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Could not schedule payroll",
      });
    } finally {
      setWorking(false);
    }
  }

  async function withdrawPayroll(payrollId: number) {
    if (!account || !configuredVaultAddress) return;
    setWorking(true);
    try {
      await ensureQdayNetwork();
      const walletClient = getWalletClient(account);
      setStatusMessage({ tone: "info", text: `Withdrawing payroll #${payrollId}…` });
      const hash = await walletClient.writeContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "withdrawPayroll",
        args: [BigInt(payrollId)],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`withdrawPayroll reverted (${hash})`);
      setStatusMessage({ tone: "success", text: `Payroll #${payrollId} cancelled and reserve returned`, txHash: hash });
      await refreshChainData(account);
    } catch (error) {
      setStatusMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Withdraw failed",
      });
    } finally {
      setWorking(false);
    }
  }

  async function deliverPayrollManually(payrollId: number) {
    if (!account || !configuredVaultAddress) return;
    setWorking(true);
    try {
      await ensureQdayNetwork();
      const walletClient = getWalletClient(account);
      setStatusMessage({ tone: "info", text: `Delivering payroll #${payrollId}…` });
      const hash = await walletClient.writeContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "deliverPayroll",
        args: [BigInt(payrollId)],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`deliverPayroll reverted (${hash})`);
      setStatusMessage({ tone: "success", text: `Payroll #${payrollId} delivered to workers`, txHash: hash });
      await refreshChainData(account);
    } catch (error) {
      setStatusMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Delivery failed",
      });
    } finally {
      setWorking(false);
    }
  }

  async function updateLimits() {
    if (!account || !configuredVaultAddress) return;
    setWorking(true);
    try {
      await ensureQdayNetwork();
      const maxP = parseUnits(newMaxPayroll.trim(), activeDecimals);
      const dailyP = parseUnits(newDailyLimit.trim(), activeDecimals);
      if (maxP <= 0n || dailyP < maxP) throw new Error("Daily limit must be >= per-payroll limit and > 0");
      const walletClient = getWalletClient(account);
      setStatusMessage({ tone: "info", text: "Updating vault payroll limits…" });
      const hash = await walletClient.writeContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "setPayrollLimits",
        args: [maxP, dailyP],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`setPayrollLimits reverted (${hash})`);
      setStatusMessage({ tone: "success", text: "Payroll limits updated on-chain", txHash: hash });
      setNewMaxPayroll("");
      setNewDailyLimit("");
      await refreshChainData(account);
    } catch (error) {
      setStatusMessage({ tone: "error", text: error instanceof Error ? error.message : "Limit update failed" });
    } finally {
      setWorking(false);
    }
  }

  async function updateDispatcher() {
    if (!account || !configuredVaultAddress) return;
    setWorking(true);
    try {
      await ensureQdayNetwork();
      if (!isAddress(newDispatcher.trim())) throw new Error("Enter a valid dispatcher address");
      const walletClient = getWalletClient(account);
      setStatusMessage({ tone: "info", text: "Replacing vault dispatcher…" });
      const hash = await walletClient.writeContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "replaceDispatcher",
        args: [getAddress(newDispatcher.trim())],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`replaceDispatcher reverted (${hash})`);
      setStatusMessage({ tone: "success", text: "Dispatcher updated on-chain", txHash: hash });
      setNewDispatcher("");
      await refreshChainData(account);
    } catch (error) {
      setStatusMessage({ tone: "error", text: error instanceof Error ? error.message : "Dispatcher update failed" });
    } finally {
      setWorking(false);
    }
  }

  async function transferControl() {
    if (!account || !configuredVaultAddress) return;
    setWorking(true);
    try {
      await ensureQdayNetwork();
      if (!isAddress(newController.trim())) throw new Error("Enter a valid controller address");
      const walletClient = getWalletClient(account);
      setStatusMessage({ tone: "info", text: "Initiating 2-step control transfer…" });
      const hash = await walletClient.writeContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "reassignControl",
        args: [getAddress(newController.trim())],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`reassignControl reverted (${hash})`);
      setStatusMessage({
        tone: "success",
        text: "Control transfer initiated — new controller must call Accept Ownership",
        txHash: hash,
      });
      setNewController("");
      await refreshChainData(account);
    } catch (error) {
      setStatusMessage({ tone: "error", text: error instanceof Error ? error.message : "Control transfer failed" });
    } finally {
      setWorking(false);
    }
  }

  async function acceptControl() {
    if (!account || !configuredVaultAddress) return;
    setWorking(true);
    try {
      await ensureQdayNetwork();
      const walletClient = getWalletClient(account);
      setStatusMessage({ tone: "info", text: "Accepting vault control…" });
      const hash = await walletClient.writeContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "acceptOwnership",
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`acceptOwnership reverted (${hash})`);
      setStatusMessage({ tone: "success", text: "You are now the vault controller", txHash: hash });
      await refreshChainData(account);
    } catch (error) {
      setStatusMessage({ tone: "error", text: error instanceof Error ? error.message : "Accept ownership failed" });
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">E</div>
          <div>
            <strong>Earnline</strong>
            <span className="sub">QDay Aevum Testnet · Chain 44005</span>
          </div>
        </div>

        <div className="topbar-right">
          <span className={`pill ${agentOnline && agentEnabled ? "pill-ok" : "pill-warn"}`}>
            <span className="dot" />
            {agentOnline ? (agentEnabled ? "Dispatcher Active" : "Agent Standby") : "Agent Offline"}
          </span>

          {account && balances && (
            <div className="wallet-metrics">
              <span>{formatToken(balances.tokenBalance, activeDecimals)} {tokenSymbol}</span>
              <span className="muted">{Number(formatEther(balances.nativeBalance)).toFixed(3)} tQDAY</span>
            </div>
          )}

          <button type="button" className="btn-primary" disabled={working} onClick={() => void connectWallet()}>
            {account ? shortAddress(account) : "Connect Wallet"}
          </button>
        </div>
      </header>

      <main className="container">
        {statusMessage && (
          <div className={`banner banner-${statusMessage.tone}`} role="status">
            <span>{statusMessage.text}</span>
            <div className="banner-actions">
              {statusMessage.txHash && (
                <a href={txUrl(statusMessage.txHash)} target="_blank" rel="noreferrer">
                  View on Explorer ↗
                </a>
              )}
              <button type="button" className="btn-ghost-sm" onClick={() => setStatusMessage(null)}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {activeTab !== "copilot" && (
          <section className="kpi-grid">
            <article className="kpi-card">
              <span className="kpi-label">Scheduled Payrolls</span>
              <strong className="kpi-value">{vault ? vault.payrollCount : "—"}</strong>
              <span className="kpi-sub">
                {metrics.dueCount > 0 ? `${metrics.dueCount} due for dispatch` : "All caught up"}
              </span>
            </article>
            <article className="kpi-card">
              <span className="kpi-label">Awaiting Reserve</span>
              <strong className="kpi-value">
                {formatToken(metrics.awaitingReserve, activeDecimals)} <small>{tokenSymbol}</small>
              </strong>
              <span className="kpi-sub">Locked in vault until payday</span>
            </article>
            <article className="kpi-card">
              <span className="kpi-label">Completed Volume</span>
              <strong className="kpi-value">
                {formatToken(metrics.completedVolume, activeDecimals)} <small>{tokenSymbol}</small>
              </strong>
              <span className="kpi-sub">Settled directly to workers</span>
            </article>
            <article className="kpi-card">
              <span className="kpi-label">Vault Caps</span>
              <strong className="kpi-value">
                {vault ? formatToken(vault.maxPayrollReserve, activeDecimals) : "—"} <small>/ batch</small>
              </strong>
              <span className="kpi-sub">
                {vault ? `${formatToken(vault.dailyPayrollLimit, activeDecimals)} ${tokenSymbol} daily cap` : "Loading…"}
              </span>
            </article>
          </section>
        )}

        <nav className="tabs" aria-label="Earnline sections">
          <button
            type="button"
            className={activeTab === "copilot" ? "tab tab-active" : "tab"}
            onClick={() => setActiveTab("copilot")}
          >
            ✦ AI Copilot
          </button>
          <button
            type="button"
            className={activeTab === "schedule" ? "tab tab-active" : "tab"}
            onClick={() => setActiveTab("schedule")}
          >
            Schedule Payroll
          </button>
          <button
            type="button"
            className={activeTab === "payrolls" ? "tab tab-active" : "tab"}
            onClick={() => setActiveTab("payrolls")}
          >
            Payrolls <span className="badge">{payrolls.length}</span>
          </button>
          <button
            type="button"
            className={activeTab === "agent" ? "tab tab-active" : "tab"}
            onClick={() => setActiveTab("agent")}
          >
            Agent & Evidence <span className="badge">{executions.length}</span>
          </button>
          <button
            type="button"
            className={activeTab === "admin" ? "tab tab-active" : "tab"}
            onClick={() => setActiveTab("admin")}
          >
            Vault Admin {(isOwner || isPendingOwner) && <span className="badge badge-ok">Owner</span>}
          </button>
        </nav>

        {activeTab === "copilot" && (
          <section className="chatgpt-page">
            <div className="chatgpt-header">
              <div className="copilot-title-row">
                <span className="ai-avatar">✦</span>
                <div>
                  <strong>Earnline Copilot</strong>
                  <span className="chatgpt-sub">
                    {aiConfigured ? aiStatus : "AI assistant offline"}
                  </span>
                </div>
              </div>
              <div className="row-actions">
                {chatMessages.length > 0 && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setChatMessages([])}
                  >
                    + New chat
                  </button>
                )}
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setActiveTab("schedule")}
                >
                  Manual Editor →
                </button>
              </div>
            </div>

            <div className="chatgpt-body" aria-live="polite">
              {chatMessages.length === 0 ? (
                <div className="chatgpt-empty">
                  <div className="chatgpt-logo">✦</div>
                  <h1>How can I help with payroll today?</h1>
                  <p className="muted">
                    Describe recipients, amounts, bonuses, or paydays in plain English. I resolve ENS names, check vault limits, and prepare the transaction for your wallet.
                  </p>
                  <div className="example-grid">
                    {[
                      {
                        title: "Pay team with ENS",
                        desc: "Pay vitalik.eth 500 tUSD8 and nick.eth 750 tUSD8 tomorrow at 9am UTC",
                        prompt: "Pay vitalik.eth 500 tUSD8 and nick.eth 750 tUSD8 tomorrow at 9am UTC",
                      },
                      {
                        title: "Split a bonus pool",
                        desc: "Split 2,000 tUSD8 equally between vitalik.eth and nick.eth in 1 hour",
                        prompt: "Split 2000 tUSD8 equally between vitalik.eth and nick.eth in 1 hour",
                      },
                      {
                        title: "Quick testnet payout",
                        desc: "Schedule a 10 tUSD8 test payout to vitalik.eth in 15 minutes",
                        prompt: "Schedule a 10 tUSD8 test payout to vitalik.eth in 15 minutes",
                      },
                      {
                        title: "Adjust an existing draft",
                        desc: "Give everyone a 10% bonus and move payday to next Friday at 5pm UTC",
                        prompt: "Give everyone on the current payroll a 10% bonus and move payday to next Friday at 5pm UTC",
                      },
                    ].map((ex, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className="example-card"
                        disabled={!aiConfigured || chatSending}
                        onClick={() => void sendChatPrompt(ex.prompt)}
                      >
                        <strong>{ex.title}</strong>
                        <span>{ex.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="chatgpt-messages">
                  {chatMessages.map((msg) => (
                    <div key={msg.id} className={`gpt-row gpt-row-${msg.role}`}>
                      {msg.role === "assistant" && <div className="ai-avatar sm">✦</div>}
                      <div className={`gpt-msg gpt-msg-${msg.role}`}>
                        <p>{msg.content}</p>
                        {msg.changesSummary && msg.changesSummary.length > 0 && (
                          <div className="chat-chips">
                            {msg.changesSummary.map((item, idx) => (
                              <span key={idx} className="change-chip">
                                ✓ {item}
                              </span>
                            ))}
                          </div>
                        )}
                        {msg.warnings && msg.warnings.length > 0 && (
                          <div className="chat-warnings">
                            {msg.warnings.map((w, idx) => (
                              <div key={idx}>! {w}</div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                  {chatSending && (
                    <div className="gpt-row gpt-row-assistant">
                      <div className="ai-avatar sm">✦</div>
                      <div className="gpt-msg gpt-msg-assistant">
                        <div className="typing-dots" aria-label="Thinking">
                          <span /><span /><span />
                        </div>
                      </div>
                    </div>
                  )}
                  <div ref={chatEndRef} />
                </div>
              )}
            </div>

            {workers.length > 0 && (
              <div className="copilot-draft-bar">
                <div className="copilot-draft-info">
                  <strong>
                    Active Draft: {workers.length} worker(s) · {formatToken(reserve, activeDecimals)} {tokenSymbol}
                  </strong>
                  <span className="muted">
                    Payday: {payDay ? new Date(payDay).toLocaleString() : "Not set"}
                    {preflight.issues.length > 0 ? ` · ${preflight.issues[0]}` : " · Ready for wallet approval"}
                  </span>
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setActiveTab("schedule")}
                  >
                    Inspect Draft
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!account || preflight.issues.length > 0 || working}
                    onClick={() => void schedulePayroll()}
                  >
                    {!account
                      ? "Connect Wallet to Sign"
                      : working
                        ? "Signing…"
                        : `Approve & Schedule (${formatToken(reserve, activeDecimals)} ${tokenSymbol})`}
                  </button>
                </div>
              </div>
            )}

            <div className="chatgpt-footer">
              <form
                className="chatgpt-composer"
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendChatPrompt();
                }}
              >
                <textarea
                  rows={1}
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void sendChatPrompt();
                    }
                  }}
                  placeholder={
                    aiConfigured
                      ? "Message Earnline Copilot… (e.g. Pay vitalik.eth 500 tUSD8 tomorrow at 9am)"
                      : "Configure AI_API_KEY to chat with Copilot"
                  }
                  disabled={!aiConfigured || chatSending}
                />
                <button
                  type="submit"
                  className="send-circle"
                  aria-label="Send message"
                  disabled={!aiConfigured || chatSending || !chatInput.trim()}
                >
                  ↑
                </button>
              </form>
              <p className="chatgpt-disclaimer">
                AI drafts &amp; validates payrolls · Your wallet always signs · QDay agent dispatches automatically on payday
              </p>
            </div>
          </section>
        )}

        {activeTab === "schedule" && (
          <div className="two-col">
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Configure Payday & Recipients</h2>
                  <p className="muted">Enter workers manually or import a CSV with ENS or 0x addresses.</p>
                </div>
                <div className="segmented">
                  <button
                    type="button"
                    className={inputMode === "builder" ? "seg seg-active" : "seg"}
                    onClick={() => setInputMode("builder")}
                  >
                    Row Builder
                  </button>
                  <button
                    type="button"
                    className={inputMode === "csv" ? "seg seg-active" : "seg"}
                    onClick={() => setInputMode("csv")}
                  >
                    CSV Import
                  </button>
                </div>
              </div>

              <div className="field">
                <label htmlFor="payday-input">Payday (local time)</label>
                <div className="payday-row">
                  <input
                    id="payday-input"
                    type="datetime-local"
                    value={payDay}
                    onChange={(e) => {
                      setPayDay(e.target.value);
                      setAiReview(null);
                    }}
                  />
                  <div className="presets">
                    {[
                      { label: "+5m", ms: 5 * 60_000 },
                      { label: "+1h", ms: 3_600_000 },
                      { label: "+1d", ms: 86_400_000 },
                      { label: "+7d", ms: 7 * 86_400_000 },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        className="btn-chip"
                        onClick={() => {
                          setPayDay(toDatetimeLocalValue(new Date(Date.now() + preset.ms)));
                          setAiReview(null);
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
                {vault && (
                  <span className="hint">
                    Day bucket usage: {formatToken(dayAlreadyScheduled, activeDecimals)} /{" "}
                    {formatToken(vault.dailyPayrollLimit, activeDecimals)} {tokenSymbol}
                  </span>
                )}
              </div>

              {inputMode === "builder" ? (
                <div className="builder">
                  <div className="builder-head">
                    <span>Wallet or ENS</span>
                    <span>Amount ({tokenSymbol})</span>
                    <span />
                  </div>
                  {rows.map((row) => (
                    <div className="builder-row" key={row.id}>
                      <input
                        placeholder="0x… or name.eth"
                        value={row.wallet}
                        onChange={(e) => {
                          const value = e.target.value;
                          setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, wallet: value } : r)));
                          setAiReview(null);
                        }}
                      />
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="250.00"
                        value={row.amount}
                        onChange={(e) => {
                          const value = e.target.value;
                          setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, amount: value } : r)));
                          setAiReview(null);
                        }}
                      />
                      <button
                        type="button"
                        className="btn-icon"
                        aria-label="Remove row"
                        disabled={rows.length === 1}
                        onClick={() => setRows((prev) => prev.filter((r) => r.id !== row.id))}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <div className="row-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={rows.length >= 64}
                      onClick={() => setRows((prev) => [...prev, makeRow("", "")])}
                    >
                      + Add Recipient
                    </button>
                    <label className="btn-secondary file-btn">
                      Upload .csv
                      <input type="file" accept=".csv,text/csv" onChange={handleCsvFileUpload} hidden />
                    </label>
                  </div>
                </div>
              ) : (
                <div className="field">
                  <div className="row-between">
                    <label htmlFor="csv-input">Recipient CSV (wallet,amount)</label>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn-chip"
                        onClick={() =>
                          setCsv(
                            "wallet,amount\n0x0000000000000000000000000000000000000001,150\n0x0000000000000000000000000000000000000002,250",
                          )
                        }
                      >
                        Load sample
                      </button>
                      <label className="btn-chip file-btn">
                        Upload .csv
                        <input type="file" accept=".csv,text/csv" onChange={handleCsvFileUpload} hidden />
                      </label>
                    </div>
                  </div>
                  <textarea
                    id="csv-input"
                    value={csv}
                    onChange={(e) => {
                      setCsv(e.target.value);
                      setAiReview(null);
                    }}
                    placeholder={"wallet,amount\nvitalik.eth,500\n0x0000000000000000000000000000000000000001,300"}
                  />
                </div>
              )}

              <div className="card-footer">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={working}
                  onClick={() => void prepareRecipients()}
                >
                  {working ? "Validating…" : "Validate & Prepare Recipients"}
                </button>
              </div>
            </section>

            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Live Draft & On-Chain Sign</h2>
                  <p className="muted">
                    Payday: {payDay ? new Date(payDay).toLocaleString() : "Not set"}
                  </p>
                </div>
                <strong className="total-pill">
                  {formatToken(reserve, activeDecimals)} {tokenSymbol}
                </strong>
              </div>

              {workers.length === 0 ? (
                <div className="empty-box">
                  Ask the <strong>AI Payroll Copilot</strong> to draft a payroll in plain English, or add workers manually.
                </div>
              ) : (
                <div className="worker-list">
                  {workers.map((w, i) => (
                    <div className="worker-item" key={`${w.wallet}-${i}`}>
                      <div>
                        {w.label && <strong className="worker-label">{w.label}</strong>}
                        <code>{w.wallet}</code>
                      </div>
                      <strong>
                        {formatToken(BigInt(w.amount), activeDecimals)} {tokenSymbol}
                      </strong>
                    </div>
                  ))}
                </div>
              )}

              {(preflight.issues.length > 0 || preflight.warnings.length > 0) && (
                <div className="preflight">
                  {preflight.issues.map((issue, idx) => (
                    <div key={`i-${idx}`} className="check-err">
                      ✕ {issue}
                    </div>
                  ))}
                  {preflight.warnings.map((warn, idx) => (
                    <div key={`w-${idx}`} className="check-warn">
                      ! {warn}
                    </div>
                  ))}
                </div>
              )}

              <div className="ai-box">
                <div className="row-between">
                  <h3>AI Advisory Review (Optional)</h3>
                  <span className="pill pill-neutral">
                    {aiReview
                      ? aiReview.recommendation === "needs_attention"
                        ? "Needs attention"
                        : "Ready for review"
                      : aiStatus}
                  </span>
                </div>
                <p className="muted small">
                  Only aggregate metrics and payday are sent — never worker addresses or names. The AI cannot sign or
                  submit transactions.
                </p>
                <label className="checkbox-row">
                  <input type="checkbox" checked={aiConsent} onChange={(e) => setAiConsent(e.target.checked)} />
                  <span>I consent to sending aggregate allocation metrics and payday to the AI provider.</span>
                </label>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={!aiConfigured || !aiConsent || workers.length === 0 || preflight.issues.length > 0 || working}
                  onClick={() => void reviewPayroll()}
                >
                  Run AI Review
                </button>
                {aiReview && (
                  <div className="ai-output">
                    <p>{aiReview.summary}</p>
                    {aiReview.concerns.length > 0 && (
                      <div>
                        <strong>Concerns</strong>
                        <ul>{aiReview.concerns.map((c, i) => <li key={i}>{c}</li>)}</ul>
                      </div>
                    )}
                    {aiReview.suggestions.length > 0 && (
                      <div>
                        <strong>Suggestions</strong>
                        <ul>{aiReview.suggestions.map((s, i) => <li key={i}>{s}</li>)}</ul>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="card-footer">
                <button
                  type="button"
                  className="btn-primary btn-lg"
                  disabled={!account || preflight.issues.length > 0 || working}
                  onClick={() => void schedulePayroll()}
                >
                  {working
                    ? "Processing transaction…"
                    : balances && balances.tokenAllowance >= reserve && reserve > 0n
                      ? `Schedule Payroll (${formatToken(reserve, activeDecimals)} ${tokenSymbol})`
                      : `Approve & Schedule (${formatToken(reserve, activeDecimals)} ${tokenSymbol})`}
                </button>
              </div>
            </section>
          </div>
        )}

        {activeTab === "payrolls" && (
          <section className="card">
            <div className="card-head">
              <div>
                <h2>On-Chain Payrolls</h2>
                <p className="muted">Live state read directly from EarnlineVault on QDay Aevum Testnet.</p>
              </div>
              <div className="row-actions">
                {account && (
                  <label className="checkbox-inline">
                    <input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} />
                    <span>My payrolls only</span>
                  </label>
                )}
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={loadingChain}
                  onClick={() => void refreshChainData(account)}
                >
                  {loadingChain ? "Syncing…" : "Refresh"}
                </button>
              </div>
            </div>

            <div className="filter-bar">
              {(["all", "awaiting", "due", "completed", "cancelled"] as PayrollFilter[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={filter === f ? "btn-chip chip-active" : "btn-chip"}
                  onClick={() => setFilter(f)}
                >
                  {f === "all"
                    ? "All"
                    : f === "awaiting"
                      ? "Awaiting"
                      : f === "due"
                        ? "Due Now"
                        : f === "completed"
                          ? "Completed"
                          : "Cancelled"}
                </button>
              ))}
            </div>

            {filteredPayrolls.length === 0 ? (
              <div className="empty-box">No payrolls match this filter yet.</div>
            ) : (
              <div className="payroll-list">
                {filteredPayrolls.map((p) => {
                  const isDue = p.stage === "Awaiting" && p.payDay <= nowSeconds;
                  const canWithdraw =
                    Boolean(account) &&
                    p.stage === "Awaiting" &&
                    p.payDay > nowSeconds &&
                    p.employer.toLowerCase() === account!.toLowerCase();
                  const canDeliver = isDispatcher && isDue;
                  const ev = evidenceByPayrollId.get(p.id);
                  const expanded = Boolean(expandedIds[p.id]);

                  return (
                    <article className="payroll-card" key={p.id}>
                      <div className="payroll-top">
                        <div className="payroll-meta">
                          <strong>Payroll #{p.id}</strong>
                          <span
                            className={`stage-pill stage-${isDue ? "due" : p.stage.toLowerCase()}`}
                          >
                            {isDue ? "Due for Dispatch" : p.stage}
                          </span>
                          <span className="muted">
                            Payday: {new Date(p.payDay * 1000).toLocaleString()} (
                            {p.stage === "Awaiting" ? formatCountdown(p.payDay, nowSeconds) : p.stage})
                          </span>
                        </div>
                        <div className="payroll-amount">
                          <strong>
                            {formatToken(p.reserve, activeDecimals)} {tokenSymbol}
                          </strong>
                          <span className="muted">{p.workers.length} worker(s)</span>
                        </div>
                      </div>

                      <div className="payroll-sub">
                        <span>
                          Employer:{" "}
                          <a href={addressUrl(p.employer)} target="_blank" rel="noreferrer">
                            <code>{shortAddress(p.employer)}</code>
                          </a>
                        </span>
                        {ev && (
                          <span>
                            Dispatched in block #{ev.blockNumber} ·{" "}
                            <a href={txUrl(ev.transactionHash)} target="_blank" rel="noreferrer">
                              View tx ↗
                            </a>
                          </span>
                        )}
                      </div>

                      <div className="payroll-actions">
                        <button
                          type="button"
                          className="btn-ghost-sm"
                          onClick={() => setExpandedIds((prev) => ({ ...prev, [p.id]: !prev[p.id] }))}
                        >
                          {expanded ? "Hide workers" : `Show workers (${p.workers.length})`}
                        </button>
                        {canWithdraw && (
                          <button
                            type="button"
                            className="btn-danger"
                            disabled={working}
                            onClick={() => void withdrawPayroll(p.id)}
                          >
                            Withdraw & Cancel
                          </button>
                        )}
                        {canDeliver && (
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={working}
                            onClick={() => void deliverPayrollManually(p.id)}
                          >
                            Deliver Now
                          </button>
                        )}
                      </div>

                      {expanded && (
                        <div className="worker-list compact">
                          {p.workers.map((w, idx) => (
                            <div className="worker-item" key={`${w.wallet}-${idx}`}>
                              <a href={addressUrl(w.wallet)} target="_blank" rel="noreferrer">
                                <code>{w.wallet}</code>
                              </a>
                              <strong>
                                {formatToken(w.amount, activeDecimals)} {tokenSymbol}
                              </strong>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {activeTab === "agent" && (
          <section className="card">
            <div className="card-head">
              <div>
                <h2>Dispatcher Agent & Execution Evidence</h2>
                <p className="muted">
                  Automated due-payroll scanner running against QDay Aevum Testnet.
                </p>
              </div>
              <button type="button" className="btn-secondary" onClick={() => void refreshAgentData()}>
                Refresh Status
              </button>
            </div>

            <div className="info-grid">
              <div>
                <span className="kpi-label">Agent Service</span>
                <strong>{agentOnline ? "Online" : "Offline"}</strong>
              </div>
              <div>
                <span className="kpi-label">Auto-Dispatch Cron</span>
                <strong>{agentEnabled ? "Enabled" : "Disabled"}</strong>
              </div>
              <div>
                <span className="kpi-label">On-Chain Dispatcher</span>
                {vault ? (
                  <a href={addressUrl(vault.dispatcher)} target="_blank" rel="noreferrer">
                    <code>{shortAddress(vault.dispatcher)}</code>
                  </a>
                ) : (
                  <strong>—</strong>
                )}
              </div>
              <div>
                <span className="kpi-label">Confirmed Dispatches</span>
                <strong>{executions.length}</strong>
              </div>
            </div>

            {executions.length === 0 ? (
              <div className="empty-box">
                No agent dispatch transactions recorded yet. Once a scheduled payroll reaches its payday, the agent
                will automatically execute <code>deliverPayroll</code> and log confirmed evidence here.
              </div>
            ) : (
              <div className="evidence-list">
                {executions.map((ev) => (
                  <div className="evidence-row" key={`${ev.payrollId}-${ev.transactionHash}`}>
                    <div>
                      <strong>Payroll #{ev.payrollId}</strong>
                      <span className="muted">
                        Block #{ev.blockNumber}
                        {ev.reserve ? ` · ${formatToken(BigInt(ev.reserve), activeDecimals)} ${tokenSymbol}` : ""}
                        {ev.confirmedAt ? ` · ${new Date(ev.confirmedAt).toLocaleString()}` : ""}
                      </span>
                    </div>
                    <a href={txUrl(ev.transactionHash)} target="_blank" rel="noreferrer">
                      <code>{shortAddress(ev.transactionHash)}</code> ↗
                    </a>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {activeTab === "admin" && (
          <section className="card">
            <div className="card-head">
              <div>
                <h2>Vault Administration</h2>
                <p className="muted">
                  Inspect on-chain configuration. Write controls require connecting the Vault Controller wallet.
                </p>
              </div>
              {isPendingOwner && (
                <button type="button" className="btn-primary" disabled={working} onClick={() => void acceptControl()}>
                  Accept Vault Ownership
                </button>
              )}
            </div>

            <div className="info-grid">
              <div>
                <span className="kpi-label">Vault Contract</span>
                {configuredVaultAddress ? (
                  <a href={addressUrl(configuredVaultAddress)} target="_blank" rel="noreferrer">
                    <code>{shortAddress(configuredVaultAddress)}</code> ↗
                  </a>
                ) : (
                  <strong>Not configured</strong>
                )}
              </div>
              <div>
                <span className="kpi-label">Payroll Asset ({tokenSymbol})</span>
                {configuredTokenAddress ? (
                  <a href={addressUrl(configuredTokenAddress)} target="_blank" rel="noreferrer">
                    <code>{shortAddress(configuredTokenAddress)}</code> ↗
                  </a>
                ) : (
                  <strong>Not configured</strong>
                )}
              </div>
              <div>
                <span className="kpi-label">Controller (Owner)</span>
                {vault ? (
                  <a href={addressUrl(vault.owner)} target="_blank" rel="noreferrer">
                    <code>{shortAddress(vault.owner)}</code>
                  </a>
                ) : (
                  <strong>—</strong>
                )}
              </div>
              <div>
                <span className="kpi-label">Dispatcher</span>
                {vault ? (
                  <a href={addressUrl(vault.dispatcher)} target="_blank" rel="noreferrer">
                    <code>{shortAddress(vault.dispatcher)}</code>
                  </a>
                ) : (
                  <strong>—</strong>
                )}
              </div>
            </div>

            {!isOwner && (
              <div className="empty-box">
                Connect the controller wallet ({vault ? shortAddress(vault.owner) : "—"}) to modify payroll caps,
                replace the dispatcher, or transfer vault control.
              </div>
            )}

            <div className="admin-grid">
              <div className="admin-box">
                <h3>Update Payroll Reserve Caps</h3>
                <p className="muted small">
                  Current: {vault ? formatToken(vault.maxPayrollReserve, activeDecimals) : "—"} per payroll /{" "}
                  {vault ? formatToken(vault.dailyPayrollLimit, activeDecimals) : "—"} daily ({tokenSymbol}).
                </p>
                <div className="builder-row two">
                  <input
                    placeholder={`Max per payroll (${tokenSymbol})`}
                    value={newMaxPayroll}
                    onChange={(e) => setNewMaxPayroll(e.target.value)}
                    disabled={!isOwner || working}
                  />
                  <input
                    placeholder={`Daily limit (${tokenSymbol})`}
                    value={newDailyLimit}
                    onChange={(e) => setNewDailyLimit(e.target.value)}
                    disabled={!isOwner || working}
                  />
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!isOwner || working || !newMaxPayroll || !newDailyLimit}
                  onClick={() => void updateLimits()}
                >
                  Update Limits
                </button>
              </div>

              <div className="admin-box">
                <h3>Replace Dispatcher</h3>
                <p className="muted small">Only the configured dispatcher can call deliverPayroll on due batches.</p>
                <input
                  placeholder="0x… new dispatcher address"
                  value={newDispatcher}
                  onChange={(e) => setNewDispatcher(e.target.value)}
                  disabled={!isOwner || working}
                />
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!isOwner || working || !newDispatcher}
                  onClick={() => void updateDispatcher()}
                >
                  Replace Dispatcher
                </button>
              </div>

              <div className="admin-box">
                <h3>Transfer Vault Control (2-Step)</h3>
                <p className="muted small">
                  Uses OpenZeppelin Ownable2Step. The new controller must accept ownership.
                  {vault && vault.pendingOwner !== ZERO_ADDRESS && (
                    <> Pending: <code>{shortAddress(vault.pendingOwner)}</code></>
                  )}
                </p>
                <input
                  placeholder="0x… new controller address"
                  value={newController}
                  onChange={(e) => setNewController(e.target.value)}
                  disabled={!isOwner || working}
                />
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={!isOwner || working || !newController}
                  onClick={() => void transferControl()}
                >
                  Initiate Transfer
                </button>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
