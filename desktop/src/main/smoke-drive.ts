import { clipboard, type BrowserWindow } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Smoke-only UI drive (never active outside the --smoke run with BOXSV_SMOKE_DRIVE set): a list of
// small steps run against the real renderer so the real screens can be exercised end to end and
// looked at. It is a test instrument, not an app feature: nothing of it is reachable in a normal run.

export type DriveStep =
  | { eval: string; as?: string }
  | { click: string }
  | { fill: [string, string] }
  | { text: string }
  | { clipboardEquals: string }
  | { notext: string }
  | { shot: string }
  | { viewport: 'narrow' | 'restore' }
  | { wait: number };

const HELPERS = `
window.__drive = {
  click(text) {
    let el;
    if (text.startsWith("css:")) el = document.querySelector(text.slice(4));
    else {
      const els = [...document.querySelectorAll("button, label.check, .card, a, summary")];
      el = els.find((e) => (e.textContent || "").includes(text) && !e.disabled);
    }
    if (!el) return "no enabled element with text: " + text;
    el.click();
    return null;
  },
  fill(label, value) {
    const els = [...document.querySelectorAll("input, textarea, select")];
    const el = els.find((e) => Array.from(e.labels || []).some(l => l.textContent.trim() === label) || (e.placeholder || "").includes(label) || ((e.closest("label")?.querySelector("span")?.textContent) || "").includes(label));
    if (!el) return "no input for: " + label;
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return null;
  },
  text() { return document.body.innerText; },
};
"ok";
`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the steps. Returns null when every step held, else the first failure as a sentence.
 * `values` collects `as` results for `{{name}}` substitution in later steps.
 */
export async function drive(win: BrowserWindow, steps: DriveStep[], shotDir: string | undefined, reportClipboard: (mode: string) => void = () => {}): Promise<string | null> {
  const values: Record<string, unknown> = {};
  const [width, height] = win.getContentSize();
  const sub = (text: string): string => text.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => (name in values ? String(values[name]) : `{{${name}}}`));
  const installed = await win.webContents.executeJavaScript(HELPERS, true);
  if (installed !== "ok") return "the drive helpers could not be installed";
  const clipboardProbe = "boxsv-disposable-clipboard-probe";
  let clipboardEcho = "";
  try {
    await clipboard.writeText(clipboardProbe);
    clipboardEcho = await clipboard.readText();
    await clipboard.clear();
  } catch { /* use the explicitly reported smoke-only fallback below */ }
  if (clipboardEcho === clipboardProbe) reportClipboard("system");
  else {
    // Some Windows sessions have no usable OS clipboard. Keep the real screens and IPC journey
    // runnable with a fixture-only in-memory clipboard; normal runs never import this behavior.
    let memory = "";
    Object.assign(clipboard, {
      writeText: async (text: string) => { memory = text; },
      readText: async () => memory,
      clear: () => { memory = ""; },
    });
    reportClipboard("memory-fallback (OS unavailable)");
  }
  for (const [index, raw] of steps.entries()) {
    const step = JSON.parse(sub(JSON.stringify(raw))) as DriveStep;
    const where = `step ${index + 1} (${Object.keys(raw)[0]})`;
    try {
      if ("wait" in step) { await sleep(step.wait); continue; }
      if ('clipboardEquals' in step) {
        try {
          const actual = await clipboard.readText();
          if (actual !== step.clipboardEquals) return `${where}: wrong receiving ID on clipboard; expected ${JSON.stringify(step.clipboardEquals)}, got ${JSON.stringify(actual)}`;
        }
        finally { await clipboard.clear(); }
        continue;
      }
      if ("viewport" in step) {
        win.setContentSize(step.viewport === 'narrow' ? 420 : width, height);
        const expected = step.viewport === 'narrow' ? 420 : width;
        for (let attempt = 0; attempt < 50; attempt++) {
          if (await win.webContents.executeJavaScript('innerWidth') === expected) break;
          await sleep(50);
        }
        if (await win.webContents.executeJavaScript('innerWidth') !== expected) return `${where}: viewport did not resize`;
        continue;
      }
      if ("eval" in step) {
        const result = await win.webContents.executeJavaScript(`Promise.resolve().then(() => (${step.eval})).then((value) => ({ ok: true, value: value === undefined ? null : value }), (error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))`, true);
        if (!result?.ok) {
          if (shotDir) {
            mkdirSync(shotDir, { recursive: true });
            const image = await win.capturePage();
            writeFileSync(join(shotDir, `failure-${index + 1}-eval.png`), image.toPNG());
          }
          return `${where}: ${result?.error || "renderer evaluation failed"}`;
        }
        if (step.as) values[step.as] = typeof result.value === "string" ? result.value : JSON.stringify(result.value);
        continue;
      }
      if ("shot" in step) {
        if (shotDir) {
          const focus:Record<string,string> = {'receive-proof':'details[open]', 'current-proof':'details[open]', 'current-strict':'.infobox:last-of-type', 'attention':'.box-tiles:last-child', 'copied':'[data-receiving-id]', 'wrong':'[role=alert]', 'missing':'[role=alert]', 'foreign':'[role=alert]'};
          if (focus[step.shot]) await win.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(focus[step.shot])})?.scrollIntoView({block:'center'})`);
          else if (step.shot.endsWith('-actions')) await win.webContents.executeJavaScript("document.querySelector('button[data-action]')?.closest('.panel')?.scrollIntoView()");
          else if (!['handover','saved','applied','race','quarantine','settings-backup-lock-narrow'].includes(step.shot) && !step.shot.startsWith('19-') && !step.shot.startsWith('20-')) await win.webContents.executeJavaScript("document.querySelector('#desk-main')?.scrollTo(0,0)");
          await sleep(350);
          mkdirSync(shotDir, { recursive: true });
          const image = await win.capturePage();
          if (/^safety-[a-z]+$/.test(step.shot)) writeFileSync(join(shotDir,`${step.shot}.txt`),await win.webContents.executeJavaScript("document.querySelector('[data-safety]').innerText"));
          writeFileSync(join(shotDir, step.shot.endsWith(".png") ? step.shot : `${step.shot}.png`), image.toPNG());
        }
        continue;
      }
      if ("text" in step) {
        // the screens settle asynchronously (a restore proof, a signing): wait for the text, up to 6 s
        let text = "";
        for (let attempt = 0; attempt < 40; attempt++) {
          await sleep(150);
          text = await win.webContents.executeJavaScript("document.body.innerText", true);
          if (text.includes(step.text)) break;
        }
        if (!text.includes(step.text)) return `${where}: expected ${JSON.stringify(step.text)}; visible page: ${text.slice(0, 4000)}`;
        continue;
      }
      await sleep(120);
      const text: string = await win.webContents.executeJavaScript("document.body.innerText", true);
      if ("notext" in step) {
        if (text.includes(step.notext)) return `${where}: the page must not contain ${JSON.stringify(step.notext)}`;
        continue;
      }
      let failure: string | null = null;
      if ("click" in step) failure = await win.webContents.executeJavaScript(`window.__drive.click(${JSON.stringify(step.click)})`, true);
      else if ("fill" in step) failure = await win.webContents.executeJavaScript(`window.__drive.fill(${JSON.stringify(step.fill[0])}, ${JSON.stringify(step.fill[1])})`, true);
      if (failure) return `${where}: ${failure}`;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return `${where}: ${detail || "renderer operation failed"}`;
    }
  }
  return null;
}
