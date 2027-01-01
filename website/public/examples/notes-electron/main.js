const { app, BrowserWindow, ipcMain } = require("electron");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const { toCsv } = require("./csv.js");

const notes = [{ id: 1, title: "First note" }];

ipcMain.handle("notes:export", () => {
  const destination = path.join(app.getPath("downloads"), "notes.csv");
  const csv = toCsv(notes);
  return writeNewFile(destination, csv);
});

function writeNewFile(destination, csv) {
  const { dir, name, ext } = path.parse(destination);
  let candidate = destination;
  for (let copy = 1; ; copy++) {
    try {
      writeFileSync(candidate, csv, { flag: "wx" });
      return candidate;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      candidate = path.join(dir, `${name} (${copy})${ext}`);
    }
  }
}

app.whenReady().then(() => {
  const window = new BrowserWindow({
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  window.loadFile("index.html");
});
