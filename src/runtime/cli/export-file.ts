import path from "node:path";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

export const writeExportFile = (outputFile: string, rendered: string, force: boolean): void => {
	const temporary = path.join(path.dirname(outputFile), `.${path.basename(outputFile)}.${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, rendered, { mode: 0o600, flag: "wx" });
		chmodSync(temporary, 0o600);
		if (force) renameSync(temporary, outputFile);
		else linkSync(temporary, outputFile);
	} finally {
		try { unlinkSync(temporary); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
};
