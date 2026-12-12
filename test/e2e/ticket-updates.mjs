import { runInPage } from "../tools/browser-page.mjs";

export async function verifyTicketUpdates(cdp, productID) {
  await runInPage(cdp, async (productID) => {
    const { setValue, submitModal, waitFor } = pageTools();
    const { request } = await import("/static/api.js");
    const { platform } = await import("/static/platform.js");
    const { state } = await import("/static/state.js");
    const { applyTicketRouteSelection, loadTickets, setSelectedTicket,
      startTicketRefreshLoop, stopTicketRefreshLoop } = await import("/static/tickets.js");
    const originalFetch = platform.fetch;
    const failures = [];
    let releaseResponse;
    function delayResponse(path, method = "GET") {
      releaseResponse = null;
      platform.fetch = async (url, options = {}) => {
        if (url !== path || (options.method || "GET") !== method) return originalFetch(url, options);
        platform.fetch = originalFetch;
        const response = await originalFetch(url, options);
        await new Promise((resolve) => { releaseResponse = resolve; });
        return response;
      };
    }

    document.querySelector("#ticketsTab").click();
    stopTicketRefreshLoop();
    try {
      const ticket = await request("/api/tickets", {
        method: "POST",
        body: JSON.stringify({ product_id: Number(productID), title: "Concurrent ticket updates" })
      });
      const path = `/api/tickets/${ticket.id}`;
      await loadTickets({ renderDetail: false });
      for (const change of ["route", "product"]) {
        delayResponse(path);
        const opening = applyTicketRouteSelection(ticket.key);
        await waitFor(() => releaseResponse, "pending ticket selection");
        if (change === "route") await applyTicketRouteSelection("");
        else setValue(document.querySelector("#productFilter"), state.ticketProductId ? "" : String(productID));
        releaseResponse();
        await opening;
        if (state.selectedTicket) failures.push(`A delayed selection reopened a ticket after a ${change} change`);
      }

      for (const phase of ["refresh", "read"]) {
        await applyTicketRouteSelection(ticket.key);
        if (phase === "read") {
          delayResponse(`${path}/read`, "POST");
          setSelectedTicket({ ...state.selectedTicket, has_unread: true }, { updateRoute: false });
          await loadTickets();
        } else {
          delayResponse(path);
          startTicketRefreshLoop({ immediate: true });
        }
        await waitFor(() => releaseResponse, `pending ${phase} response`);
        stopTicketRefreshLoop();
        const detail = document.querySelector("#ticketDetailPane");
        const reply = `Reply saved during ${phase}`;
        setValue(detail.querySelector("[name='body']"), reply);
        detail.querySelector("[data-comment-send]").click();
        await submitModal("Send this reply?");
        await waitFor(() => state.selectedTicket?.comments?.some((comment) => comment.body === reply), "saved reply");
        releaseResponse();
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!state.selectedTicket?.comments?.some((comment) => comment.body === reply) || !detail.textContent.includes(reply)) {
          failures.push(`A delayed ${phase} response overwrote the saved reply`);
        }
        stopTicketRefreshLoop();
      }

      await applyTicketRouteSelection(ticket.key);
      const detail = document.querySelector("#ticketDetailPane");
      const draft = detail.querySelector("[name='body']");
      setValue(draft, "Unsent reply");
      await request(path, { method: "PATCH", body: JSON.stringify({ priority: "urgent", title: "Remote edit" }) });
      startTicketRefreshLoop({ immediate: true });
      await waitFor(() => state.selectedTicket?.priority === "urgent", "remote priority update");
      stopTicketRefreshLoop();
      const priority = detail.querySelector("[name='priority']");
      if (priority.value !== "urgent" || detail.querySelector("[name='title']").value !== "Remote edit") {
        failures.push("Remote changes did not reach the ticket form");
      }
      if (!draft.isConnected || draft.value !== "Unsent reply") failures.push("Refresh replaced the reply editor");
      const assignee = detail.querySelector("[name='assignee_user_id']");
      setValue(assignee, String(state.user.id));
      await waitFor(() => state.selectedTicket?.assignee_user_id === state.user.id, "assignee autosave");
      const saved = await request(path);
      if (saved.priority !== "urgent") failures.push("Editing the assignee reverted a remote priority change");

      delayResponse(path, "PATCH");
      setValue(priority, "low");
      await waitFor(() => releaseResponse, "pending priority save");
      setValue(priority, "urgent");
      setValue(assignee, "");
      releaseResponse();
      await waitFor(() => state.selectedTicket?.id === ticket.id && !state.selectedTicket.assignee_user_id, "queued saves completed");
      if (priority.value !== "urgent" || (await request(path)).priority !== "urgent") {
        failures.push("A delayed autosave undid the latest priority change");
      }
      if (failures.length) throw new Error(failures.join("\n"));
    } finally {
      releaseResponse?.();
      platform.fetch = originalFetch;
      startTicketRefreshLoop();
    }
  }, productID);
}
