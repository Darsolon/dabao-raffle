// Results: the Publish button.
import { post, showError } from "./common.js";

const button = document.getElementById("publish");
button.addEventListener("click", async () => {
  if (!confirm(`Publish ${button.dataset.what} on the internet?`)) return;
  showError(null);
  button.disabled = true;
  button.textContent = "Publishing…";
  try {
    await post(button.dataset.url);
    button.hidden = true;
    document.getElementById("published").hidden = false;
  } catch (e) {
    showError(e);
  }
  button.disabled = false;
  button.textContent = "Publish";
});
