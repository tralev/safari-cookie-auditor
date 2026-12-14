import {initialState, transition} from "./review-machine.js";
import {PublicSuffixList} from "./core.js";
import {ReviewLocks} from "./coordination.js";
import {SettingsStore} from "./settings.js";
import {SafariGateway} from "./safari.js";
import {ReviewController} from "./review-controller.js";
import {ActivityView} from "./activity.js";
import {ReviewView} from "./review-view.js";

async function start() {
  document.querySelectorAll("button,input,textarea").forEach(control => { control.disabled = true; });
  try {
    const gateway = new SafariGateway(browser);
    const locks = new ReviewLocks(navigator.locks);
    let controller;
    const activityController={get isMutating(){return controller?.isMutating??false;},get state(){return controller?.state??{scanReady:false};},scan:async()=>{if(!controller)throw new Error('Reload the review after restoring activity access.');await controller.scan();},auditRecovery:pending=>controller?.auditRecovery(pending)};
    new ActivityView(document,gateway.audit,activityController,locks);
    await gateway.audit.open();
    const psl = new PublicSuffixList(await gateway.suffixList());
    const settings = new SettingsStore({storage: gateway.storage, changes: gateway.storageChanges, locks, psl});
    let view;
    controller = new ReviewController({gateway, settings, locks, psl, onChange: state => view.render(state)});
    view = new ReviewView(document, controller);
    window.addEventListener("beforeunload", event => { if (controller.isMutating) { event.preventDefault(); event.returnValue = ""; } });
    window.addEventListener("pagehide", () => controller.dispose(), {once: true});
    // A restored page must initialize again; its old subscriptions and review are invalid.
    window.addEventListener("pageshow", event => { if (event.persisted) window.location.reload(); });
    await controller.initialize();
  } catch (error) {
    document.querySelectorAll("button,input,textarea").forEach(control => { if(!control.closest("#activity"))control.disabled = true; });
    const failed = transition(initialState(), {type:"initializationFailed", message:`Initialization failed: ${error.message}`});
    document.getElementById("status").textContent = failed.data.message;
  }
}
start();
