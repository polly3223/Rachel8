import { spawn } from "node:child_process";

interface Packet {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string; code?: number };
}

/** Minimal JSONL RPC transport; protocol-specific behavior lives in the provider. */
export class RpcClient {
  private sequence = 0;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  readonly closed: Promise<never>;
  readonly send: (packet: Packet) => void;
  readonly stop: () => void;
  readonly name: string;
  private fail: (error: Error) => void;
  private dead = false;
  onEvent: (method: string, params: unknown) => void = () => undefined;
  onRequest: (method: string, params: unknown) => Promise<unknown> = (method) =>
    Promise.reject(new Error(`Unsupported server request: ${method}`));
  constructor(send: (packet: Packet) => void, stop: () => void = () => undefined, name = "Codex") {
    this.send = send;
    this.stop = stop;
    this.name = name;
    const { promise, reject } = Promise.withResolvers<never>();
    this.closed = promise;
    this.fail = reject;
    this.closed.catch(() => undefined);
  }
  accept(packet: Packet): void {
    if (packet.method) {
      if (packet.id === undefined) this.onEvent(packet.method, packet.params);
      else
        this.onRequest(packet.method, packet.params)
          .then(
            (result) => this.send({ id: packet.id, result }),
            (error) =>
              this.send({ id: packet.id, error: { code: -32601, message: String(error) } }),
          )
          .catch(() => undefined);
    } else if (typeof packet.id === "number") {
      const pending = this.pending.get(packet.id);
      if (!pending) return;
      this.pending.delete(packet.id);
      clearTimeout(pending.timer);
      if (packet.error) pending.reject(new Error(packet.error.message));
      else pending.resolve(packet.result);
    }
  }
  call<T>(method: string, params: unknown, timeout = 90_000): Promise<T> {
    if (this.dead) return Promise.reject(new Error(`${this.name} connection closed`));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer =
        timeout > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`${this.name} ${method} timed out`));
            }, timeout)
          : undefined;
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  close(error = new Error(`${this.name} connection closed`)): void {
    if (this.dead) return;
    this.dead = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.fail(error);
    this.stop();
  }
}

export function connectStdio(
  name: string,
  command: string,
  args: string[],
  signal?: AbortSignal,
): RpcClient {
  signal?.throwIfAborted();
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const client = new RpcClient(
    (packet) =>
      child.stdin.write(
        `${JSON.stringify(name === "Codex" ? packet : { jsonrpc: "2.0", ...packet })}\n`,
      ),
    () => child.kill("SIGTERM"),
    name,
  );
  const abort = () => client.close(new DOMException("Stopped", "AbortError"));
  signal?.addEventListener("abort", abort, { once: true });
  // Do not log raw provider stderr: tool arguments and authentication details can appear there.
  child.stderr.resume();
  // JSONL is delimited by LF. Bun's readline also splits U+2028/U+2029 inside JSON strings.
  child.stdout.setEncoding("utf8");
  let buffer = "";
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let packet: Packet;
      try {
        packet = JSON.parse(line) as Packet;
      } catch {
        client.close(new Error(`Invalid ${name} protocol message`));
        return;
      }
      try {
        client.accept(packet);
      } catch (error) {
        client.close(new Error(`${name} message handler failed`, { cause: error }));
        return;
      }
    }
  });
  child.stdin.on("error", (error) => client.close(error));
  child.once("error", (error) => client.close(error));
  child.once("exit", (code) => {
    signal?.removeEventListener("abort", abort);
    client.close(new Error(`${name} exited (${code})`));
  });
  return client;
}

export async function connectCodex(cli: string, signal?: AbortSignal): Promise<RpcClient> {
  const client = connectStdio(
    "Codex",
    process.execPath,
    [cli, "app-server", "--listen", "stdio://"],
    signal,
  );
  try {
    await client.call("initialize", {
      clientInfo: { name: "rachel8", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    client.send({ method: "initialized", params: {} });
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
