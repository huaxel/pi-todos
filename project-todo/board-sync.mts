/**
 * Optional, best-effort sync of todo lifecycle events to a Vercel Board.
 *
 * The todo files remain the canonical source of truth; the board is only a
 * notification/coordination layer. Notifications are fire-and-forget and
 * never fail the underlying todo operation.
 *
 * Enable with environment variables:
 *   PI_BOARD_CHANNEL   channel to post to (required to enable)
 *   PI_BOARD_PROFILE   agent profile name for --as (default: "pi")
 *   PI_BOARD_BIN       vercel CLI binary (default: "vercel")
 *
 * Only routing metadata is posted (id, event, status, title) — never the todo
 * body, so sensitive matter notes stay in the repo.
 *
 * This module imports nothing from the store: the store calls it, so keeping
 * the dependency one-way avoids a cycle.
 */
import { spawn } from "node:child_process";

/** A post that has not finished by now is abandoned, not retried. */
const NOTIFY_TIMEOUT_MS = 10_000;

export type BoardTodoEvent = "claimed" | "released" | "closed";

/** Everything a notice may carry. A todo body has no field here on purpose. */
export interface BoardNotice {
	/** Canonical raw id, used for the `todo=<id>` label. */
	id: string;
	/** Display form, e.g. `TODO-1a2b3c4d`. */
	displayId: string;
	status: string;
	title: string;
}

/**
 * Posts one notice and returns immediately. The todo operation is already
 * durable on disk, so it must not wait on the board: a slow or unreachable
 * CLI would otherwise delay the caller up to the timeout, which a CLI user
 * feels as a hanging command.
 */
export function boardNotify(event: BoardTodoEvent, notice: BoardNotice): void {
	const channel = process.env.PI_BOARD_CHANNEL?.trim();
	if (!channel) return;

	const profile = process.env.PI_BOARD_PROFILE?.trim() || "pi";
	const bin = process.env.PI_BOARD_BIN?.trim() || "vercel";
	const text = `[${notice.displayId}] ${event} (status=${notice.status}) ${notice.title}`;

	try {
		// Detached and unref'd, so the caller can exit without waiting, while a
		// post already in flight is not cut short by that exit.
		const child = spawn(
			bin,
			["board", "post", channel, text, "--label", `todo=${notice.id}`, "--no-sync", "--as", profile],
			{ detached: true, stdio: "ignore" },
		);
		// A missing binary reports here; without a listener that event would
		// crash the caller, which is exactly what best-effort means not to do.
		child.on("error", () => {});
		// A long-lived caller (Pi) still bounds a hung post; a short-lived one
		// exits first and leaves the child to finish on its own.
		const timer = setTimeout(() => child.kill("SIGKILL"), NOTIFY_TIMEOUT_MS);
		timer.unref();
		child.unref();
	} catch {
		// Best-effort telemetry: board unreachable, CLI missing, not logged in.
		// The todo operation must not fail because of this.
	}
}
