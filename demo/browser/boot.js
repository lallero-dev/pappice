import { ready, startBackend } from "./transport.js";
import { el } from "./static/components.js";

const baseURL = new URL("./", import.meta.url);
const status = document.querySelector("#browserStatus");

function fail(message) {
  status.textContent = message;
  status.setAttribute("role", "alert");
}

function addDemoSignIn(form) {
  const submit = form.querySelector("button[type='submit']");
  const manual = el("details", {}, [
    el("summary", {}, "Sign in with another account"),
    ...form.querySelectorAll("label"),
    submit
  ]);
  form.querySelector("h1").textContent = "Choose a demo role";
  for (const role of ["Admin", "Staff", "Customer"]) {
    const button = el("button", {
      type: "button",
      className: role === "Admin" ? "primary-button" : "ghost-button",
      "data-demo-role": role.toLowerCase()
    }, `Try as ${role}`);
    button.addEventListener("click", () => {
      if (submit.disabled) return;
      manual.open = false;
      form.elements.email.value = `${button.dataset.demoRole}@example.test`;
      form.elements.password.value = "pappice-demo";
      form.requestSubmit();
    });
    form.append(button);
  }
  form.append(el("p", { className: "auth-note" }, "Sign out to switch roles in this tab."), manual);
}

document.querySelector("#browserReset").addEventListener("click", () => {
  if (confirm("Reset this private demo? All changes in this tab will be lost.")) {
    history.replaceState(null, "", baseURL);
    location.reload();
  }
});

startBackend(location.href, fail);
try {
  await ready;
  status.textContent = "Private demo · Reload to reset";
  document.querySelector("#browserReset").disabled = false;
  addDemoSignIn(document.querySelector("#loginForm"));
  await import("./static/app.js");
} catch (error) {
  fail(String(error?.message || error));
}
