// Why a database call failed, as one word a log line may carry (FOL-797).
// The ops log never carries an error's words (they can hold SQL, parameters or
// addresses; drizzle's own message is "Failed query: <sql>"). So the message
// of each link of the cause chain is only MATCHED here against known driver
// and pooler phrases, and the log gets the word of the first that matches.

const REASONS: Array<[RegExp, string]> = [
  [/server login has been failing|server_login_retry/i, "pooler_login_failing"],
  [/no more connections allowed|max_client_conn|too many (clients|connections)|remaining connection slots/i, "too_many_clients"],
  [/timeout exceeded when trying to connect/i, "checkout_timeout"],
  [/connection terminated due to connection timeout/i, "connect_timeout"],
  [/query read timeout|statement timeout|canceling statement/i, "query_timeout"],
  [/connection terminated unexpectedly|connection terminated|server closed the connection|client has encountered a connection error/i, "connection_lost"],
  [/ECONNRESET|EPIPE|read ECONN/i, "socket_reset"],
  [/ECONNREFUSED/i, "refused"],
  [/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i, "unreachable"],
  [/ENOTFOUND|EAI_AGAIN/i, "dns"],
  [/the database system is (starting up|shutting down|in recovery)|admin shutdown|terminating connection/i, "database_restarting"],
  [/password authentication failed|SASL|no pg_hba/i, "auth"],
  [/self.signed|certificate|SSL|TLS/i, "tls"],
  [/tick timed out/i, "tick_timeout"],
  [/pooler error|pgbouncer/i, "pooler_error"],
];

/** A word for the failure, or "other". Reads messages, returns only a fixed word. */
export function dbFailureReason(err: unknown): string {
  let e: unknown = err;
  for (let depth = 0; e && depth < 6; depth += 1) {
    const text = [(e as { message?: unknown }).message, (e as { code?: unknown }).code].filter((x) => typeof x === "string").join(" ");
    // A query's own text is in drizzle's message; a pooler or driver phrase is
    // looked for only in the part before it.
    const head = text.split(/Failed query:/i)[0];
    for (const [re, word] of REASONS) if (re.test(head)) return word;
    e = (e as { cause?: unknown }).cause;
  }
  return "other";
}
