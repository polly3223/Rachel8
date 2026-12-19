import { commandArg } from "../../lib/command.ts";
import {
  cancelLoginSession,
  getLoginStatusMessage,
  startLoginSession,
  submitLoginCode,
} from "../../lib/login-session.ts";
import type { BotContext } from "../bot.ts";

export async function handleLogin(ctx: BotContext): Promise<void> {
  await ctx.reply(await startLoginSession());
}

export async function handleLoginCode(ctx: BotContext): Promise<void> {
  const code = commandArg(ctx.message?.text);
  if (!code) {
    await ctx.reply("Usage: /login_code <code>");
    return;
  }

  await ctx.reply(await submitLoginCode(code));
}

export async function handleLoginCancel(ctx: BotContext): Promise<void> {
  await ctx.reply(await cancelLoginSession());
}

export async function handleLoginStatus(ctx: BotContext): Promise<void> {
  await ctx.reply(await getLoginStatusMessage());
}
