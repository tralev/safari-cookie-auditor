const openButton = document.getElementById("open");
openButton.addEventListener("click", async () => {
  openButton.disabled = true;
  document.getElementById("openStatus").textContent = "";
  try {
    await browser.tabs.create({url: browser.runtime.getURL("review.html"), active: true});
    // Safari dismisses the popup when the new tab becomes active.
  } catch (error) {
    document.getElementById("openStatus").textContent = `Could not open the review: ${error.message}`;
  } finally {
    openButton.disabled = false;
  }
});
