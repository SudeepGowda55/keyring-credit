// Types of outcome.mjs (plain ESM so the browser, the Vercel function and node --test share it)
export type Msg = { topic: string; seq: number; ts: string; body: Record<string, any> | null };
export type Run = { ts: string; result: string | null };
export type Link = { label: string; url: string };
export type Outcome = {
  ensName: string; alias: string | null; escrow: string; escrowNow: { hbar: number; deleted: boolean } | null; openOk: boolean;
  kind: "liquidated" | "repaid" | "exit" | "open" | "matured" | "closed" | "unknown"; text: string; at: string | null; links: Link[]; schedule?: string | null;
};
export const EXIT_RESERVE_HBAR: number;
export function fromMirror(m: any): Msg;
export function tsIso(ts: string): string;
export function txUrl(network: string, ts: string): string;
export function aliasToEns(msgs: Msg[]): Map<string, string>;
export function decideOutcome(x: { ensName: string; escrow: string; openSeq: number; network?: string; maturity?: number | null; now?: number; lender?: Msg[]; liquidator?: Msg[];
  account?: { hbar: number; deleted: boolean } | null; exit?: Run | null; liquidationRun?: Run | null }): Outcome;
export function loanOutcome(x: { ensName: string; escrow: string; exitSchedule?: string | null; hcsTopic: string; hcsSeq: number | string; liquidatorTopic?: string | null;
  maturity?: number | null; network?: string; mirror: string; now?: number; maxPages?: number }, getJson: (url: string) => Promise<any>): Promise<Outcome>;
