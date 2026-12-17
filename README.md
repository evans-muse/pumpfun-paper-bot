# pumpfun-paper-bot

Conservative deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Sprint.
Buys only mature bonding curves with real SOL reserves and broad buyer flow, small fixed
stakes (0.05 SOL, max 5 open), take-profit / stop-loss / trailing / time exits.
Paper money only; no real funds, no network, no secrets.

Run: `node main.ts` (Node >= 22.18), SDK vendored in `vendor/makefun-bot.ts`.
