import { generateExampleCode } from "./aegis-otp.js";

async function initializeAegisDemo() {
  const demo = document.querySelector("[data-aegis-demo]");
  if (demo === null) return;
  const clock = demo.querySelector("input[type=range]");
  const controls = demo.querySelectorAll("input, button");
  const status = demo.querySelector("[data-aegis-status]");
  const checkResult = document.querySelector("[data-aegis-check-result]");
  let revision = 0;
  let displayedTime;
  let calculationUnavailable = false;
  let checkLabel;
  const example = {
    seconds: demo.querySelector("[data-aegis-seconds]").textContent.trim(),
    block: demo.querySelector("[data-aegis-block]").textContent.trim(),
    division: demo.querySelector("[data-aegis-division]").textContent.trim(),
    code: demo.querySelector("[data-aegis-code]").textContent.trim(),
  };

  const showExample = () => {
    clock.value = example.seconds;
    demo.querySelector("[data-aegis-seconds]").textContent = example.seconds;
    demo.querySelector("[data-aegis-block]").textContent = example.block;
    demo.querySelector("[data-aegis-division]").textContent = example.division;
    demo.querySelector("[data-aegis-code]").textContent = example.code;
    displayedTime = {
      seconds: Number(example.seconds),
      block: Number(example.block),
    };
  };

  const renderTimeLabels = () => {
    if (displayedTime) {
      const { seconds, block } = displayedTime;
      demo.querySelector("[data-aegis-window]").textContent = t(
        "{start}–{end} seconds",
        { start: block * 30, end: block * 30 + 29 },
      );
      clock.setAttribute(
        "aria-valuetext",
        t("{seconds} seconds, time block {block}", { seconds, block }),
      );
    }
    status.textContent = calculationUnavailable
      ? t(
          "Interactive calculation is unavailable in this browser. The example shows the code at 59 seconds.",
        )
      : "";
  };
  const renderCheckLabel = () => {
    if (checkLabel) checkResult.textContent = checkLabel();
  };
  const refreshLabels = () => {
    renderTimeLabels();
    renderCheckLabel();
  };

  const updateTime = async (seconds) => {
    const currentRevision = ++revision;
    try {
      const code = await generateExampleCode(seconds);
      if (currentRevision !== revision) return false;
      const block = Math.floor(seconds / 30);
      demo.querySelector("[data-aegis-seconds]").textContent = String(seconds);
      demo.querySelector("[data-aegis-block]").textContent = String(block);
      demo.querySelector("[data-aegis-division]").textContent =
        `floor(${seconds} / 30)`;
      demo.querySelector("[data-aegis-code]").textContent = code;
      displayedTime = { seconds, block };
      calculationUnavailable = false;
      renderTimeLabels();
      return true;
    } catch {
      if (currentRevision === revision) {
        calculationUnavailable = true;
        showExample();
        renderTimeLabels();
      }
      return false;
    }
  };

  if (!(await updateTime(Number(clock.value)))) return refreshLabels;
  const syncRestoredClock = () => {
    const seconds = Number(clock.value);
    if (displayedTime.seconds !== seconds) void updateTime(seconds);
    else revision++;
  };
  window.addEventListener("pageshow", syncRestoredClock);
  syncRestoredClock();
  controls.forEach((control) => {
    control.disabled = false;
  });
  clock.addEventListener("input", async () => {
    await updateTime(Number(clock.value));
  });
  demo.querySelectorAll("[data-aegis-time]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      if (event.defaultPrevented) return;
      clock.value = button.getAttribute("data-aegis-time");
      await updateTime(Number(clock.value));
    });
  });

  const checkButton = document.querySelector("[data-aegis-check]");
  checkButton.disabled = false;
  checkButton.addEventListener("click", async (event) => {
    if (event.defaultPrevented) return;
    if (checkButton.getAttribute("aria-disabled") === "true") return;
    checkButton.setAttribute("aria-disabled", "true");
    checkLabel = () => t("Checking…");
    renderCheckLabel();
    try {
      const response = await fetch(
        new URL("../showcase/aegis/test-vectors.json", import.meta.url),
      );
      if (!response.ok) throw new Error("Reference data unavailable");
      const vectors = readReferenceCases(await response.json());
      let passed = 0;
      for (const vector of vectors) {
        for (const digits of [6, 8]) {
          const code = await generateExampleCode(vector.seconds, digits);
          if (code === vector.sha1.slice(-digits)) passed += 1;
        }
      }
      checkLabel = () =>
        t(
          "{passed} / {total} checks passed (six reference cases, at six and eight digits).",
          {
            passed,
            total: vectors.length * 2,
          },
        );
    } catch {
      checkLabel = () => t("Could not run the reference checks. Try again.");
    } finally {
      renderCheckLabel();
      checkButton.removeAttribute("aria-disabled");
    }
  });
  return refreshLabels;
}

function readReferenceCases({ vectors }) {
  const timestamps = new Set([
    59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000,
  ]);
  const complete =
    Array.isArray(vectors) &&
    vectors.length === timestamps.size &&
    vectors.every(
      ({ seconds, sha1 }) =>
        timestamps.delete(seconds) &&
        typeof sha1 === "string" &&
        /^\d{8}$/u.test(sha1),
    );
  if (!complete) throw new Error("Incomplete reference data");
  return vectors;
}

let t = (message, values = {}) =>
  message.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (match, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );

const refreshLabels = await initializeAegisDemo();
import("./i18n.js").then(
  ({ t: translate }) => {
    t = translate;
    refreshLabels?.();
  },
  (cause) => {
    console.error("Aegis demo translation failed", cause);
  },
);
