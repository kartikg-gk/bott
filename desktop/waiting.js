// Shows what the app says about the server, with a way to try again when it could not start.
const message = document.getElementById("message");
const actions = document.getElementById("actions");

window.bott.onState((state) => {
  message.textContent = state.message;
  actions.style.display = state.phase === "failed" ? "flex" : "none";
});
document.getElementById("retry").addEventListener("click", () => window.bott.retry());
document.getElementById("log").addEventListener("click", () => window.bott.showLog());
