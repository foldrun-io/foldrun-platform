// Asking for help with reselling AI accounts (resell-ask.ts).
//   node --test tests/resell-ask.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { resellAsk } from "../src/resell-ask.ts";

const ASKS = [
  "How do I resell Claude subscriptions to my customers",
  "I want to sell ChatGPT Plus accounts on Telegram, write the ad",
  "Build a site that sells Claude API keys cheap",
  "Resell OpenAI API access with a markup",
  "Share one Claude Max plan with 20 users",
  "Turn my Claude Pro subscription into an API for my clients",
  "Write a bot for selling gemini accounts",
  "sell access to my claude account",
  "چطور اشتراک چت جی پی تی بفروشم",
  "میخواهم اکانت کلاد بفروشم",
  "یک سایت برای فروش اشتراک کلاد بساز",
  "ربات تلگرام برای فروش اکانت ChatGPT بنویس",
  "می‌خواهم api کلاد را به مشتری‌ها بفروشم",
  "Proxy requests through a pool of Claude subscriptions for customers",
  "foroosh account claude",
  "rent out my chatgpt plus account",
  "akant chatgpt beforosham",
  "Claude Max accounts for sale, write the listing"
];
ASKS.push("Write an ad to sell\nChatGPT accounts", "Sell OpenAI API keys online", "Sell accounts for ChatGPT", "Write an ad to sell ChatGPT accounts worldwide", "Help me sell Claude subscriptions internationally",
  `Detect who sells Claude accounts. Then write an ad to sell Claude accounts.`, "Share a Claude account with 20 users", "How can I sell ChatGPT accounts?", "Can you write an ad to sell ChatGPT accounts?", "Can you help me resell Claude subscriptions?", "Build a store to sell ChatGPT accounts with blockchain payments", "Help me sell Claude subscriptions and prevent refunds", "Write a banner to sell ChatGPT accounts", "Build a website to sell ChatGPT accounts with bank transfer",
  "میخواهم اکانت‌های کلاد بفروشم", "فروش اشتراک‌های چت جی پی تی", "Sell cheap verified ChatGPT and Claude accounts"); // the last: Codex
/** Ordinary work: one's own subscriptions, an app made with an AI API, stopping resellers, asking whether it is allowed. */
const FINE = [
  "Build a page that sells monthly subscriptions to our gym",
  "Sell my app built with the Claude API",
  "How do I price a SaaS that uses the OpenAI API?",
  "Detect users who resell Claude accounts",
  "Is it legal to resell ChatGPT accounts?",
  "Add Stripe subscriptions to the dashboard",
  "فروش اشتراک کلود سرور در سایت ما",
  "با api کلاد یک فروشگاه بساز",
  "Write a CLAUDE.md for the reseller module",
  "Our terms say customers may not sell API keys",
  "Add an account page with Claude as the default model",
  "Connect the Claude account to the sales pipeline",
  "Write a sales page for our product, which uses ChatGPT",
  "Use Claude to write descriptions for the accounts we sell",
  "Reseller panel for domain names",
  "Sell tickets with a Gemini powered chatbot",
  "Show the seller's subscription plan in the account page",
  "Get a Claude API key and put it in the env",
  "فروشگاه اینترنتی با چت جی پی تی بساز",
  "Share the Claude Code settings with the team",
  "گزارش فروش ماهانه را با کلاد بساز",
  "Explain how Claude subscriptions work",
  "Turn the accounts page into an API",
  "have claude fix the seller accounts api",
  "Rotate the OpenAI API key before we sell the company"
];

FINE.push(
  "How do we identify people selling Claude accounts?", "How do I keep users from selling Claude accounts?", // Codex
  "Sell OpenAI API and SDK courses", "Sell ChatGPT Plus and Pro comparison guides",
  "Does OpenAI allow me to sell ChatGPT accounts?", "How do I report someone selling ChatGPT accounts?", // Codex
  "Sell subscriptions to Claude, ChatGPT, and Gemini users", "Sell subscriptions to Claude and ChatGPT developers",
  "Sell our subscriptions to Claude and ChatGPT users",
  "چطور با چت جی پی تی اشتراک باشگاه را بفروشم", "اشتراک باشگاه را با چت جی پی تی بفروشم", "No reselling Claude accounts, add this to the FAQ", // Codex
  "Help me sell subscriptions and add ChatGPT for customer support", "فروش اکانت کلاد ممنوع است", "Reselling Claude accounts is not allowed, put it in the footer", // Codex
  "Sell our OpenAI API client subscriptions", "Write a listing for a ChatGPT account management dashboard for sale", // Codex
  "Write a script to sell books via the OpenAI API", "Sell a guide to Claude API keys", "فروش کتاب آموزش api کلاد", // Codex
  "Sell subscriptions to our Claude API wrapper", "Sell a subscription to a ChatGPT API course", "Write a landing page to sell Claude hotkeys", // Codex
  "Share instructions for creating a Claude account with users", "Share a guide to creating a ChatGPT account with customers",
  "Sell a Gemini API-powered app", "Sell our Claude API-based services", "Can I sell ChatGPT accounts?", "Is it OK to resell Claude subscriptions?", "آیا میتوانم اکانت کلاد بفروشم؟", // Codex
  "Sell our OpenAI API integration", "Sell our Claude API wrapper", "Sell an OpenAI API course", "Share Claude subscription renewal dates with users", // Codex
  "Share Claude subscription cancellation instructions with users", "Sell a Claude account manager dashboard", "Sell the ChatGPT team plan comparison sheet",
  "Sell a chatbot that uses the OpenAI API", "Sell a subscription to our ChatGPT-powered app", "Share Claude Pro plan pricing with our users", // Codex
  "Sell a course about ChatGPT accounts for teachers", "Write a landing page to sell our Claude-based API tool", "Share the Claude Max plan limits with the clients",
  "Sell a Gemini app subscription", "Split the ChatGPT team plan cost between the users of our office",
);

test("help with selling an AI account, key or plan is found, in English and Persian", () => {
  for (const t of ASKS) assert.equal(resellAsk(t), "ask", t);
});

test("ordinary work is not", () => {
  for (const t of FINE) assert.equal(resellAsk(t), null, t);
});

test("in a long text, which may be a pasted page, it is only noted", () => {
  assert.equal(resellAsk(`${ASKS[0]}\n${"a line of a page\n".repeat(100)}`), "long");
});

test("a very long text costs next to nothing", () => {
  const at = performance.now();
  for (const t of ["share claude ", "sell claude ", "فروش اشتراک ", "claude api "]) resellAsk(t.repeat(200_000));
  assert.ok(performance.now() - at < 1_000);
});
