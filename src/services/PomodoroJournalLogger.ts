import { TFile, moment as obsidianMoment } from "obsidian";
import {
	createDailyNote,
	getDailyNote,
	getAllDailyNotes,
	appHasDailyNotesPluginLoaded,
} from "obsidian-daily-notes-interface";
import type TaskNotesPlugin from "../main";
import type { PomodoroSession } from "../types";
import { createTaskNotesLogger } from "../utils/tasknotesLogger";

const logger = createTaskNotesLogger({ tag: "Services/PomodoroJournalLogger" });

type DailyNoteMoment = Parameters<typeof getDailyNote>[0];

function toDailyNoteMoment(date: Date): DailyNoteMoment {
	return (obsidianMoment as unknown as (input: Date) => DailyNoteMoment)(date);
}

// Convert western digits in a string to Persian digits.
const PERSIAN_DIGITS = ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"];
function toPersianDigits(input: string): string {
	return input.replace(/[0-9]/g, (d) => PERSIAN_DIGITS[Number(d)]);
}

// Strip a wikilink / path to its display basename, e.g. "[[Projects/Foo|Foo]]" -> "Foo".
function cleanReference(value: string): string {
	let text = value.trim();
	const wikiMatch = text.match(/^\[\[(.*)\]\]$/);
	if (wikiMatch) {
		text = wikiMatch[1];
	}
	if (text.includes("|")) {
		text = text.split("|").pop() ?? text;
	}
	if (text.includes("/")) {
		text = text.split("/").pop() ?? text;
	}
	return text.trim();
}

/**
 * Appends a human-readable row to a Markdown table under a configurable heading
 * in the daily note (default: "## 🍅 پومودورو‌های امروز"). This is separate from
 * TaskNotes' native frontmatter session storage; it mirrors the visible Persian
 * journal-log table from the standalone Pomodoro plugin so existing dataviewjs
 * stats keep working.
 */
export class PomodoroJournalLogger {
	constructor(private plugin: TaskNotesPlugin) {}

	async logWorkSession(session: PomodoroSession): Promise<void> {
		try {
			if (!this.plugin.settings.pomodoroJournalTableEnabled) {
				return;
			}
			if (session.type !== "work") {
				return;
			}
			if (!appHasDailyNotesPluginLoaded()) {
				logger.warn("Daily Notes core plugin not loaded; skipping journal-table log", {
					category: "persistence",
					operation: "pomodoro-journal-log",
				});
				return;
			}

			const endMs = session.endTime ? Date.parse(session.endTime) : Date.now();
			const endDate = Number.isFinite(endMs) ? new Date(endMs) : new Date();

			const row = await this.buildRow(session, endDate);
			const file = await this.resolveDailyNote(endDate);
			if (!file) {
				return;
			}

			await this.appendRow(file, row);
		} catch (error) {
			logger.error("Failed to log pomodoro to journal table", {
				category: "persistence",
				operation: "pomodoro-journal-log",
				error,
			});
		}
	}

	private async buildRow(session: PomodoroSession, endDate: Date): Promise<string> {
		const hh = String(endDate.getHours()).padStart(2, "0");
		const mm = String(endDate.getMinutes()).padStart(2, "0");
		const time = toPersianDigits(`${hh}:${mm}`);

		// Actual worked minutes from active periods (falls back to planned duration).
		let seconds = 0;
		for (const period of session.activePeriods ?? []) {
			const start = Date.parse(period.startTime);
			const end = period.endTime ? Date.parse(period.endTime) : Date.now();
			if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
				seconds += (end - start) / 1000;
			}
		}
		const minutes = seconds > 0 ? Math.round(seconds / 60) : session.plannedDuration;
		const durationCell = toPersianDigits(String(minutes));

		let category = "—";
		let project = "—";
		let note = "—";

		if (session.taskPath) {
			const task = await this.plugin.cacheManager.getTaskInfo(session.taskPath);
			if (task) {
				note = task.title || note;
				if (task.contexts && task.contexts.length > 0) {
					category = cleanReference(String(task.contexts[0]));
				} else if (task.tags && task.tags.length > 0) {
					category = cleanReference(String(task.tags[0]));
				}
				if (task.projects && task.projects.length > 0) {
					project = cleanReference(String(task.projects[0]));
				}
			}
		}

		return `| ${time} | ${category} | ${project} | ${note} | ${durationCell} |`;
	}

	private async resolveDailyNote(date: Date): Promise<TFile | null> {
		const dailyNoteMoment = toDailyNoteMoment(date);
		const allDailyNotes = getAllDailyNotes();
		let file = getDailyNote(dailyNoteMoment, allDailyNotes);
		if (!file) {
			file = await createDailyNote(dailyNoteMoment);
		}
		return file ?? null;
	}

	private async appendRow(file: TFile, newRow: string): Promise<void> {
		const heading =
			this.plugin.settings.pomodoroJournalTableHeading?.trim() ||
			"## 🍅 پومودورو‌های امروز";
		const headerRow = "| زمان | دسته | پروژه | توضیح | ⏱️ |";
		const separatorRow = "|:----:|------|-------|-------|:--:|";

		const content = await this.plugin.app.vault.read(file);
		const lines = content.split("\n");

		// Find the heading line.
		let headingLine = -1;
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].includes(heading)) {
				headingLine = i;
				break;
			}
		}

		if (headingLine !== -1) {
			// Table exists under heading: insert after the last contiguous "|" row.
			let lastPipeLine = headingLine;
			for (let j = headingLine + 1; j < lines.length; j++) {
				if (lines[j].startsWith("|")) {
					lastPipeLine = j;
				} else if (lastPipeLine > headingLine) {
					break;
				}
			}
			lines.splice(lastPipeLine + 1, 0, newRow);
		} else {
			// No section yet: create it before the last "---", else append at end.
			let dashLine = -1;
			for (let k = lines.length - 1; k >= 0; k--) {
				if (lines[k].trim() === "---") {
					dashLine = k;
					break;
				}
			}
			const section = ["", heading, "", headerRow, separatorRow, newRow, ""];
			if (dashLine !== -1) {
				lines.splice(dashLine, 0, ...section);
			} else {
				lines.push(...section);
			}
		}

		await this.plugin.app.vault.modify(file, lines.join("\n"));
	}
}
