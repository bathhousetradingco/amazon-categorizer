import fs from "node:fs";

const version = String(process.argv[2] || "").trim();
if(!/^\d{8,}$/.test(version)){
  console.error("A numeric migration version is required.");
  process.exit(2);
}

const migrationList = fs
  .readFileSync(0, "utf8")
  .replace(/\u001b\[[0-9;]*m/g, "");

const isRecordedRemotely = migrationList
  .split(/\r?\n/)
  .some((line) => {
    const cells = line
      .replaceAll("`", "")
      .split(/[|│]/)
      .map((cell) => cell.trim());
    return cells.length >= 3 && cells[1] === version;
  });

process.exit(isRecordedRemotely ? 0 : 1);
