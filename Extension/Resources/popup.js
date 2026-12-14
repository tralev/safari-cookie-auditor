import {SafariGateway} from "./safari.js";
const openButton = document.getElementById("open");
openButton.addEventListener("click", async () => {
  openButton.disabled = true;
  document.getElementById("openStatus").textContent = "";
  try {
    const gateway = new SafariGateway(browser);
    await gateway.audit.open();
    await gateway.openReview();
    // Safari dismisses the popup when the new tab becomes active.
  } catch (error) {
    document.getElementById("openStatus").textContent = `Could not open the review: ${error.message}`;
  } finally {
    openButton.disabled = false;
  }
});
