import { request } from "./api.js";
import { attachmentList, bindAttachmentDropZone, bindAttachmentPasteZone, selectedFiles, setAttachmentFiles, ticketAttachmentField } from "./attachments.js";
import { badge, debounce, el, labelize, relativeTime } from "./components.js";
import { richTextNodes } from "./rich-text.js";
import { DEFAULT_TICKET_STATUSES, TICKET_AUTOSAVE_DELAY_MS, TICKET_PAGE_SIZE, TICKET_REFRESH_INTERVAL_MS, TICKET_SORT_LABELS, els, fullDateFormatter, state } from "./state.js";
import { accountLabel, accountName, canAccessProductsView, canAddInternalNote, canCommentTicket, canCreateTicket, canEditTicket, canReplyToTicket, canUseAssigneeFilter, currentProduct, isAdmin, isCustomer, productDisplayName } from "./access.js";
import { confirmAction, emptyState, selectOptions, showAppAlert, showError } from "./ui.js";

let app = {};
let ticketLoadRequestID = 0;
let ticketDetailRequestID = 0;
let ticketRefreshTimer = 0;
let ticketRefreshInFlight = false;
const commentDrafts = new Map();
const pendingTicketFields = new WeakSet();

export function initTickets(options) {
  app = options;
  bindTicketEvents();
}

export function resetTickets() {
  stopTicketRefreshLoop();
  ticketLoadRequestID += 1;
  setSelectedTicket(null, { updateRoute: false });
  state.renderedTicketDetailId = null;
  commentDrafts.clear();
  state.tickets = [];
  state.ticketCounts = emptyTicketCounts();
  state.ticketPage = { limit: TICKET_PAGE_SIZE, offset: 0, hasMore: false };
  resetTicketFilters();
  els.ticketList.replaceChildren();
  els.ticketDetailPane.replaceChildren();
  renderTicketsUnreadBadge(0);
}

function bindTicketEvents() {
  els.ticketFilterButton.addEventListener("click", (event) => {
    event.stopPropagation();
    app.closeProfileMenu();
    toggleTicketPopover(els.ticketFilterPopover, els.ticketFilterButton);
  });
  els.ticketSortButton.addEventListener("click", (event) => {
    event.stopPropagation();
    app.closeProfileMenu();
    toggleTicketPopover(els.ticketSortPopover, els.ticketSortButton);
  });
  els.ticketFilterPopover.addEventListener("click", (event) => event.stopPropagation());
  els.ticketSortPopover.addEventListener("click", (event) => event.stopPropagation());
  els.ticketPopoverBackdrop.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeTicketPopovers();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshTicketsSoon();
  });
  window.addEventListener("focus", refreshTicketsSoon);
  els.newTicketButton.addEventListener("click", openTicketCreateModal);
  document.addEventListener("pappice-attachment-limit", (event) => {
    showAppAlert(`You can attach up to ${event.detail.maxFiles} files.`);
  });

  els.searchInput.addEventListener("input", debounce(() => {
    state.filters.q = els.searchInput.value.trim();
    renderTicketFilterButton();
    loadTickets({ resetPage: true }).catch(showError);
  }, 180));
  els.productFilter.addEventListener("change", () => {
    state.ticketProductId = Number(els.productFilter.value) || null;
    setSelectedTicket(null);
    renderProductFilter();
    renderAssigneeFilter();
    updateProductActions();
    loadTickets({ resetPage: true }).catch(showError);
  });
  els.assigneeFilter.addEventListener("change", () => {
    state.filters.assigneeUserId = els.assigneeFilter.value.trim();
    renderTicketFilterButton();
    loadTickets({ resetPage: true }).catch(showError);
  });
  els.unreadFilter.addEventListener("change", () => {
    state.filters.unread = els.unreadFilter.checked;
    renderTicketFilterButton();
    loadTickets({ resetPage: true }).catch(showError);
  });
  els.ticketSortSelect.addEventListener("change", () => setTicketSortValue(els.ticketSortSelect.value));
  els.clearTicketFiltersButton.addEventListener("click", () => {
    closeTicketPopovers();
    clearTicketFilters();
  });
  for (const button of document.querySelectorAll("[data-sort-key]")) {
    button.addEventListener("click", () => {
      const dir = button.dataset.sortKey === state.sort.key
        ? state.sort.dir
        : button.dataset.sortDefaultDir || state.sort.dir;
      setTicketSortValue(`${button.dataset.sortKey}:${dir}`);
      closeTicketPopovers();
    });
  }
  for (const button of document.querySelectorAll("[data-sort-dir]")) {
    button.addEventListener("click", () => {
      setTicketSortValue(`${state.sort.key}:${button.dataset.sortDir}`);
      closeTicketPopovers();
    });
  }
}

export function applyTicketRouteSelection(key) {
  const summary = state.tickets.find((item) => item.key === key);
  return selectTicket(summary || { key }, { updateRoute: false });
}

async function selectTicket({ key, id }, { updateRoute = true } = {}) {
  let ticket = null;
  if (key) {
    const requestID = ++ticketDetailRequestID;
    try {
      ticket = await request(id ? `/api/tickets/${id}` : `/api/tickets/key/${encodeURIComponent(key)}`);
    } catch (error) {
      if (requestID !== ticketDetailRequestID) return false;
      if (updateRoute) throw error;
      showError(error);
    }
    if (requestID !== ticketDetailRequestID) return false;
  }
  setSelectedTicket(ticket, { updateRoute });
  renderTicketsView();
  return !key || Boolean(ticket);
}

function toggleTicketPopover(popover, button) {
  if (!popover || !button) return;
  const open = popover.hidden;
  closeTicketPopovers();
  popover.hidden = !open;
  button.setAttribute("aria-expanded", String(open));
  if (open && els.ticketPopoverBackdrop) {
    els.ticketPopoverBackdrop.hidden = false;
  }
}

export function closeTicketPopovers() {
  for (const [popover, button] of [
    [els.ticketFilterPopover, els.ticketFilterButton],
    [els.ticketSortPopover, els.ticketSortButton]
  ]) {
    if (!popover || !button) continue;
    popover.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }
  if (els.ticketPopoverBackdrop) {
    els.ticketPopoverBackdrop.hidden = true;
  }
}

export async function loadTickets({ renderDetail = true, resetPage = false, offset = null } = {}) {
  const requestID = ++ticketLoadRequestID;
  if (state.products.length === 0) {
    state.tickets = [];
    state.ticketCounts = emptyTicketCounts();
    state.ticketPage = { limit: TICKET_PAGE_SIZE, offset: 0, hasMore: false };
    renderTicketsUnreadBadge(0);
    renderTicketsView();
    return { stale: false };
  }
  const params = new URLSearchParams();
  if (state.filters.q) params.set("q", state.filters.q);
  if (canUseAssigneeFilter() && state.filters.assigneeUserId) params.set("assignee_user_id", state.filters.assigneeUserId);
  if (state.filters.unread) params.set("unread", "1");
  for (const status of state.filters.statuses) params.append("status", status);
  if (usesDefaultStatusView()) params.set("include_unread_outside_status", "1");
  const productID = state.ticketProductId || null;
  if (productID) params.set("product_id", String(productID));
  params.set("sort", state.sort.key);
  params.set("direction", state.sort.dir);
  const requestedOffset = resetPage ? 0 : Math.max(0, offset ?? state.ticketPage.offset);
  params.set("limit", String(TICKET_PAGE_SIZE));
  params.set("offset", String(requestedOffset));
  const payload = await request(`/api/tickets?${params.toString()}`);
  if (requestID !== ticketLoadRequestID) return { stale: true };
  if (productID !== (state.ticketProductId || null)) return { stale: true };
  const tickets = payload.tickets || [];
  if (tickets.length === 0 && requestedOffset > 0) {
    return loadTickets({
      renderDetail,
      offset: Math.max(0, requestedOffset - TICKET_PAGE_SIZE)
    });
  }
  state.tickets = tickets;
  state.ticketCounts = { ...emptyTicketCounts(), ...(payload.counts || {}) };
  state.ticketPage = {
    limit: Number(payload.limit || TICKET_PAGE_SIZE),
    offset: Number(payload.offset ?? requestedOffset),
    hasMore: Boolean(payload.has_more)
  };
  renderTicketsUnreadBadge(Number(payload.unread_total || 0));
  if (renderDetail) {
    renderTicketsView();
  } else {
    renderCounts();
    renderSortHeaders();
    renderTicketList();
  }
  return { stale: false };
}

export function startTicketRefreshLoop({ immediate = false } = {}) {
  stopTicketRefreshLoop();
  scheduleTicketRefresh(immediate ? 0 : TICKET_REFRESH_INTERVAL_MS);
}

export function stopTicketRefreshLoop() {
  window.clearTimeout(ticketRefreshTimer);
  ticketRefreshTimer = 0;
}

function scheduleTicketRefresh(delay = TICKET_REFRESH_INTERVAL_MS) {
  stopTicketRefreshLoop();
  if (!state.user) return;
  ticketRefreshTimer = window.setTimeout(() => {
    ticketRefreshTimer = 0;
    refreshTicketsInBackground()
      .catch(handleTicketRefreshError)
      .finally(() => scheduleTicketRefresh());
  }, delay);
}

export function refreshTicketsSoon() {
  if (canRefreshTicketsInBackground()) scheduleTicketRefresh(0);
}

function canRefreshTicketsInBackground() {
  return Boolean(state.user) &&
    state.products.length > 0 &&
    state.view === "tickets" &&
    !els.appView.hidden &&
    document.visibilityState !== "hidden";
}

async function refreshTicketsInBackground() {
  if (!canRefreshTicketsInBackground() || ticketRefreshInFlight) return;
  ticketRefreshInFlight = true;
  const selectedId = state.selectedTicket?.id;
  const previousConversationRevision = ticketConversationRevision(state.selectedTicket);
  try {
    const refreshedList = await loadTickets({ renderDetail: false });
    if (!canRefreshTicketsInBackground() || refreshedList?.stale) return;
    if (selectedId && state.selectedTicket?.id === selectedId) {
      await refreshSelectedTicket(state.selectedTicket, previousConversationRevision);
    }
  } finally {
    ticketRefreshInFlight = false;
  }
}

async function refreshSelectedTicket(previous, previousConversationRevision) {
  let updated;
  try {
    updated = await request(`/api/tickets/${previous.id}`);
  } catch (error) {
    if (error?.status === 404 && state.selectedTicket === previous) {
      setSelectedTicket(null, { updateRoute: false });
      await loadTickets();
      app.syncRoute({ replace: true });
      return;
    }
    throw error;
  }
  if (state.selectedTicket !== previous || state.view !== "tickets") return;
  applySelectedTicketUpdate(updated, previousConversationRevision);
}

function applySelectedTicketUpdate(updated, previousConversationRevision) {
  if (!updated?.id || state.selectedTicket?.id !== updated.id || state.view !== "tickets") return;
  replaceTicket(updated);
  if (ticketConversationRevision(updated) === previousConversationRevision) return;
  if (replaceTicketConversation(updated)) {
    markTicketRead(updated).catch(showError);
    return;
  }
  renderTicketDetail();
}

function replaceTicketConversation(ticket) {
  const form = els.ticketDetailPane?.querySelector(".ticket-detail-form");
  const currentConversation = form?.querySelector(".conversation-stream");
  if (!form || !currentConversation || state.renderedTicketDetailId !== ticket.id) return false;
  const followLatest = isConversationNearBottom(currentConversation);
  const previousScrollTop = currentConversation.scrollTop;
  const updatedConversation = comments(ticket);
  currentConversation.replaceWith(updatedConversation);
  if (followLatest) {
    scrollTicketConversationToBottom(form, { smooth: true });
  } else {
    updatedConversation.scrollTop = previousScrollTop;
  }
  return true;
}

function isConversationNearBottom(conversation) {
  return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 48;
}

function ticketConversationRevision(ticket) {
  if (!ticket) return "";
  return JSON.stringify([
    ticket.id,
    ticket.description || "",
    ticket.requester_user_id || 0,
    ticket.requester_name || "",
    ticket.requester_email || "",
    ticket.created_by_user_id || 0,
    ticket.created_by_name || "",
    ticket.created_at || "",
    attachmentRevision(ticket.attachments),
    (ticket.comments || []).map((comment) => [
      comment.id,
      comment.author_user_id || 0,
      comment.author || "",
      comment.body || "",
      comment.visibility || "",
      comment.created_at || "",
      attachmentRevision(comment.attachments)
    ]),
    (ticket.status_changes || []).map((change) => [
      change.id,
      change.actor_user_id || 0,
      change.actor_name || "",
      change.previous_status || "",
      change.current_status || "",
      change.created_at || ""
    ])
  ]);
}

function attachmentRevision(attachments = []) {
  return (attachments || []).map((attachment) => [
    attachment.id,
    attachment.filename || "",
    attachment.content_type || "",
    attachment.size_bytes || 0
  ]);
}

function handleTicketRefreshError(error) {
  if (error?.status === 401) {
    showError(error);
    return;
  }
  console.warn("Ticket refresh failed", error);
}

export function renderProductFilter() {
  els.productFilter.replaceChildren();
  if (state.products.length === 0) {
    els.productFilter.append(new Option("No products", ""));
    els.productFilter.disabled = true;
    renderTicketFilterButton();
    return;
  }
  els.productFilter.disabled = false;
  els.productFilter.append(new Option("All products", ""));
  for (const product of state.products) {
    els.productFilter.append(new Option(productDisplayName(product), String(product.id)));
  }
  els.productFilter.value = state.ticketProductId ? String(state.ticketProductId) : "";
  renderTicketFilterButton();
}

export function updateProductActions() {
  els.adminTab.hidden = !isAdmin();
  els.productTab.hidden = !canAccessProductsView();
  els.addProductButton.hidden = !isAdmin();
  els.newTicketButton.hidden = !canCreateTicket();
  if (state.view === "admin" && !isAdmin()) app.switchView("tickets");
  if (state.view === "product" && !canAccessProductsView()) app.switchView("tickets");
}

function renderTicketsView() {
  syncTicketMobileState();
  renderCounts();
  renderSortHeaders();
  renderTicketList();
  renderTicketDetail();
}

function renderCounts() {
  const counts = state.ticketCounts;
  els.statusFilterList.replaceChildren();
  for (const status of state.meta.statuses) {
    const active = state.filters.statuses.includes(status);
    const button = el("button", { className: "status-folder", type: "button", "data-filter-status": status }, [
      el("span", { className: "status-folder-label" }, labelize(status)),
      el("span", { className: "status-folder-count" }, String(counts[status] || 0))
    ]);
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.addEventListener("click", () => {
      toggleStatusFilter(status);
      loadTickets({ resetPage: true }).catch(showError);
    });
    els.statusFilterList.append(button);
  }
  renderTicketFilterButton();
}

export function defaultStatusFilters() {
  const defaults = DEFAULT_TICKET_STATUSES.filter((status) => state.meta.statuses.includes(status));
  return defaults.length > 0 ? defaults : state.meta.statuses.slice(0, 1);
}

function toggleStatusFilter(status) {
  const active = new Set(state.filters.statuses);
  if (active.has(status)) {
    if (active.size === 1) return;
    active.delete(status);
  } else {
    active.add(status);
  }
  state.filters.statuses = state.meta.statuses.filter((candidate) => active.has(candidate));
  state.filters.statusCustomized = true;
}

export function renderAssigneeFilter() {
  const section = els.assigneeFilter?.closest(".popover-section");
  if (!canUseAssigneeFilter()) {
    state.filters.assigneeUserId = "";
    if (section) section.hidden = true;
    if (els.assigneeFilter) els.assigneeFilter.replaceChildren(new Option("Anyone", ""));
    renderTicketFilterButton();
    return;
  }
  if (section) section.hidden = false;
  const current = state.filters.assigneeUserId;
  const options = assigneeOptions(state.ticketProductId, current);
  options[0] = { value: "", label: "Anyone" };
  els.assigneeFilter.replaceChildren();
  for (const option of options) {
    els.assigneeFilter.append(new Option(option.label, option.value));
  }
  els.assigneeFilter.value = current;
  els.assigneeFilter.disabled = options.length <= 1 && !current;
  renderTicketFilterButton();
}

function emptyTicketCounts() {
  const counts = { all: 0 };
  for (const status of state.meta.statuses) counts[status] = 0;
  return counts;
}

function hasActiveTicketFilters() {
  return Boolean(state.filters.q) || activeTicketFilterCount() > 0;
}

function activeTicketFilterCount() {
  let count = 0;
  if (state.ticketProductId) count += 1;
  if (canUseAssigneeFilter() && state.filters.assigneeUserId) count += 1;
  if (state.filters.unread) count += 1;
  if (!usesDefaultStatusView()) count += 1;
  return count;
}

function renderTicketFilterButton() {
  if (!els.ticketFilterButton || !els.ticketFilterBadge) return;
  const count = activeTicketFilterCount();
  els.ticketFilterButton.classList.toggle("active", count > 0);
  els.ticketFilterBadge.hidden = count === 0;
  els.ticketFilterBadge.textContent = String(count);
  if (els.unreadFilter) els.unreadFilter.checked = state.filters.unread;
  if (els.clearTicketFiltersButton) els.clearTicketFiltersButton.disabled = !hasActiveTicketFilters();
}

function renderTicketsUnreadBadge(count) {
  if (!els.ticketsUnreadBadge) return;
  els.ticketsUnreadBadge.hidden = count === 0;
  els.ticketsUnreadBadge.textContent = String(count);
}

function sameStatuses(left, right) {
  if (left.length !== right.length) return false;
  const values = new Set(left);
  return right.every((status) => values.has(status));
}

function usesDefaultStatusView() {
  return !state.filters.statusCustomized && sameStatuses(state.filters.statuses, defaultStatusFilters());
}

function resetTicketFilters() {
  state.filters.q = "";
  state.filters.assigneeUserId = "";
  state.filters.statuses = defaultStatusFilters();
  state.filters.statusCustomized = false;
  state.filters.unread = false;
  state.ticketProductId = null;
  els.searchInput.value = "";
  els.productFilter.value = "";
  els.assigneeFilter.value = "";
  els.unreadFilter.checked = false;
}

function clearTicketFilters() {
  resetTicketFilters();
  renderAssigneeFilter();
  updateProductActions();
  renderCounts();
  loadTickets({ resetPage: true }).catch(showError);
}

function renderTicketList() {
  els.ticketList.replaceChildren();
  if (state.products.length === 0) {
    els.ticketList.append(emptyState({
      title: isAdmin() ? "Create a product to start" : "No products available",
      body: isAdmin()
        ? "Products group tickets by the customer, service, or team you support."
        : "Ask an administrator to add your account to a product before opening tickets.",
      actionLabel: isAdmin() ? "New Product" : "",
      onAction: isAdmin() ? app.openProductModal : null
    }));
    return;
  }
  const tickets = ticketsForList();
  if (tickets.length === 0) {
    if (hasActiveTicketFilters()) {
      els.ticketList.append(emptyState({
        title: "No tickets match these filters",
        body: "Clear the filters to return to the default view.",
        actionLabel: "Clear Filters",
        onAction: clearTicketFilters
      }));
      return;
    }
    els.ticketList.append(emptyState({
      title: "No tickets yet",
      body: canCreateTicket()
        ? "Create the first ticket for this view."
        : "Tickets will appear here when customers or staff open them.",
      actionLabel: canCreateTicket() ? "New Ticket" : "",
      onAction: canCreateTicket() ? openTicketCreateModal : null
    }));
    return;
  }
  for (const ticket of tickets) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "ticket-row";
    row.classList.toggle("active", ticket.id === state.selectedTicket?.id);
    row.classList.toggle("unread", Boolean(ticket.has_unread));
    row.addEventListener("click", () => toggleTicketSelection(ticket).catch(showError));
    const product = ticketProductParts(ticket);
    const productLabel = el("span", { className: "ticket-row-product" }, product.name);
    if (ticket.has_unread) {
      productLabel.prepend(el("span", { className: "ticket-unread-dot", title: "Unread" }));
    }
    row.append(
      productLabel,
      el("span", { className: "ticket-row-time" }, relativeTime(ticket.updated_at)),
      el("span", { className: "ticket-row-title" }, ticket.title || "Untitled ticket"),
      el("span", { className: "ticket-row-footer" }, [
        badge(ticket.status, `status-${ticket.status}`),
        badge(ticket.priority, `priority-${ticket.priority}`),
        el("span", { className: "ticket-row-person" }, ticketPersonLabel(ticket))
      ])
    );
    els.ticketList.append(row);
  }
  if (state.ticketPage.offset > 0 || state.ticketPage.hasMore) {
    els.ticketList.append(ticketPagination());
  }
}

function ticketsForList() {
  const selected = state.selectedTicket;
  if (!selected || state.tickets.some((ticket) => ticket.id === selected.id)) return state.tickets;
  return [selected, ...state.tickets];
}

function ticketPagination() {
  const { limit, offset, hasMore } = state.ticketPage;
  const previous = el("button", { className: "ghost-button", type: "button" }, "Previous");
  const next = el("button", { className: "ghost-button", type: "button" }, "Next");
  previous.disabled = offset === 0;
  next.disabled = !hasMore;
  const goToPage = async (nextOffset, button) => {
    previous.disabled = true;
    next.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      await loadTickets({ renderDetail: false, offset: nextOffset });
      els.ticketList.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    } catch (error) {
      showError(error);
      renderTicketList();
    }
  };
  previous.addEventListener("click", () => goToPage(Math.max(0, offset - limit), previous));
  next.addEventListener("click", () => goToPage(offset + limit, next));
  return el("div", { className: "ticket-pagination" }, [
    previous,
    el("span", { className: "ticket-page-number" }, `Page ${Math.floor(offset / limit) + 1}`),
    next
  ]);
}

async function toggleTicketSelection(summary) {
  if (state.selectedTicket?.id === summary.id) {
    closeSelectedTicket();
    return;
  }
  await selectTicket(summary);
}

function ticketPersonLabel(ticket) {
  if (ticket.assignee_user_id) {
    const assignee = state.assignees.find((candidate) =>
      candidate.product_id === ticket.product_id && candidate.user_id === ticket.assignee_user_id
    );
    return assignee ? accountName(assignee) : ticket.assignee_email || "Unavailable assignee";
  }
  return ticket.requester_name || ticket.requester_email || "Unassigned";
}

function renderSortHeaders() {
  if (els.ticketSortSelect) {
    els.ticketSortSelect.value = `${state.sort.key}:${state.sort.dir}`;
  }
  if (els.ticketSortLabel) {
    els.ticketSortLabel.textContent = `By ${TICKET_SORT_LABELS[state.sort.key] || labelize(state.sort.key)}`;
  }
  for (const button of document.querySelectorAll("[data-sort-key]")) {
    const active = button.dataset.sortKey === state.sort.key;
    button.classList.toggle("active", active);
    button.classList.toggle("desc", active && state.sort.dir === "desc");
    button.classList.toggle("asc", active && state.sort.dir === "asc");
    button.setAttribute("aria-sort", active ? (state.sort.dir === "desc" ? "descending" : "ascending") : "none");
  }
  for (const button of document.querySelectorAll("[data-sort-dir]")) {
    const active = button.dataset.sortDir === state.sort.dir;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function setTicketSortValue(value) {
  const [key, dir] = String(value || "").split(":");
  if (!key) return;
  state.sort.key = key;
  state.sort.dir = dir === "asc" ? "asc" : "desc";
  renderSortHeaders();
  loadTickets({ resetPage: true }).catch(showError);
}

function ticketProductParts(ticket) {
  const product = currentProduct(ticket.product_id);
  const key = ticket.product_key || product?.key || "";
  const name = ticket.product_name || productDisplayName(product) || key || "Product";
  return {
    key,
    name
  };
}

function ticketProductLabel(ticket) {
  return ticketProductParts(ticket).name;
}

function renderTicketDetail() {
  if (!els.ticketDetailPane) return;
  const ticket = state.selectedTicket;
  els.ticketDetailPane.replaceChildren();
  if (!ticket) {
    state.renderedTicketDetailId = null;
    els.ticketDetailPane.append(emptyState({
      title: "No ticket selected",
      body: state.tickets.length === 0
        ? "Tickets matching the current view will appear here."
        : "Select a ticket from the list to read the conversation."
    }));
    return;
  }

  const isNewlyOpenedTicket = state.renderedTicketDetailId !== ticket.id;
  const editable = canEditTicket(ticket);
  const canComment = canCommentTicket(ticket);
  const form = el("form", { className: "ticket-detail-form" });
  form.append(ticketDetailContent({
    ticket,
    editable,
    canComment
  }));

  form.addEventListener("submit", (event) => event.preventDefault());
  if (editable) bindTicketAutosave(form, ticket);
  if (canComment) bindCommentComposer(form, ticket);

  els.ticketDetailPane.append(form);
  state.renderedTicketDetailId = ticket.id;
  scrollTicketConversationToBottom(form, { smooth: !isNewlyOpenedTicket });
  markTicketRead(ticket).catch(showError);
}

async function markTicketRead(ticket) {
  if (!ticket?.id || !ticket.has_unread) return;
  const updated = await request(`/api/tickets/${ticket.id}/read`, { method: "POST" });
  if (state.selectedTicket === ticket) applySelectedTicketUpdate(updated, ticketConversationRevision(ticket));
  await loadTickets({ renderDetail: false });
}

function scrollTicketConversationToBottom(root, { smooth = false } = {}) {
  const conversation = root.querySelector(".conversation-stream");
  if (!conversation) return;
  const behavior = smooth && !prefersReducedMotion() ? "smooth" : "auto";
  const scroll = (mode = behavior) => {
    const top = Math.max(0, conversation.scrollHeight - conversation.clientHeight);
    if (mode === "smooth") {
      conversation.scrollTo({ top, behavior: "smooth" });
      return;
    }
    const previousBehavior = conversation.style.scrollBehavior;
    conversation.style.scrollBehavior = "auto";
    conversation.scrollTop = top;
    conversation.style.scrollBehavior = previousBehavior;
  };
  requestAnimationFrame(() => {
    scroll();
    requestAnimationFrame(() => scroll(behavior === "smooth" ? "smooth" : "auto"));
  });
  window.setTimeout(() => scroll("auto"), smooth ? 450 : 80);
  for (const image of conversation.querySelectorAll("img")) {
    if (!image.complete) image.addEventListener("load", () => scroll("auto"), { once: true });
  }
}

function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches || false;
}

async function createTicketFromForm(data, form) {
  const payload = ticketCreatePayload(data);
  const body = ticketCreateRequestBody(payload, form);
  const created = await request(`/api/products/${payload.product_id}/tickets`, { method: "POST", body });
  state.ticketProductId = payload.product_id;
  const createdStatus = created.status || "open";
  if (createdStatus && !state.filters.statuses.includes(createdStatus)) {
    state.filters.statuses = [createdStatus];
  }
  setSelectedTicket(created);
  await app.loadProducts();
}

function ticketDetailContent({ ticket, editable, canComment }) {
  const wrap = el("div", { className: "ticket-detail" });
  const mobileHeader = ticketMobileHeader(ticket);
  const header = el("div", { className: "detail-header" });
  if (editable) {
    header.append(ticketTextField("", "title", ticket?.title || "", {
      autocomplete: "off",
      className: "ticket-title-input",
      maxlength: 160,
      placeholder: "Title",
      required: true
    }));
  } else {
    header.append(el("h3", {}, ticket.title));
  }

  const main = el("section", { className: "ticket-main" });
  const conversation = comments(ticket);
  const composer = canComment ? commentComposer(ticket) : el("div");
  main.append(conversation, composer);
  const attachmentInput = composer.querySelector(".attachment-input");
  if (attachmentInput) bindAttachmentDropZone(main, attachmentInput, "conversation-drop-active");

  const side = ticketSidePanel(ticket, editable);

  const conversationPanel = el("section", { className: "ticket-conversation-panel" }, [mobileHeader, header, main]);
  wrap.append(el("div", { className: "ticket-detail-grid" }, [conversationPanel, side]));
  return wrap;
}

function ticketMobileHeader(ticket) {
  const back = el("button", { className: "mobile-ticket-back", type: "button" }, "Back");
  back.addEventListener("click", () => closeSelectedTicket());
  const info = el("button", { className: "mobile-ticket-info", type: "button" }, "Info");
  info.addEventListener("click", () => openTicketInfoSheet(ticket));
  return el("div", { className: "ticket-mobile-header" }, [
    back,
    el("div", { className: "ticket-mobile-title" }, [
      el("strong", { title: ticket.title || "Untitled ticket" }, ticket.title || "Untitled ticket")
    ]),
    info
  ]);
}

function ticketSidePanel(ticket, editable) {
  return el("aside", { className: "ticket-side" }, [
    el("section", { className: "side-section" }, ticketProperties(ticket, editable))
  ]);
}

function openTicketInfoSheet(ticket) {
  const current = state.selectedTicket || ticket;
  if (!current) return;
  const editable = canEditTicket(current);
  const content = el("div", { className: "ticket-info-sheet" }, [
    ticketSidePanel(current, editable)
  ]);
  els.modalHost.open({
    title: "Ticket Info",
    content,
    hideFooter: true,
    size: "compact"
  });
  if (editable) bindTicketAutosave(els.modalHost.form, current);
}

function ticketDeleteAction(ticket) {
  const remove = el("button", {
    className: "danger ticket-delete-button",
    "data-delete-ticket": "true",
    type: "button"
  }, [trashIcon(), el("span", {}, "Delete ticket")]);
  remove.addEventListener("click", () => deleteCurrentTicket(ticket, remove).catch(showError));
  return ticketProperty("Danger", remove);
}

function trashIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "ticket-delete-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.append(
    svgPath("M3 6h18", { "stroke-linecap": "round" }),
    svgPath("M8 6V4h8v2"),
    svgPath("m19 6-1 14H6L5 6"),
    svgPath("M10 11v5", { "stroke-linecap": "round" }),
    svgPath("M14 11v5", { "stroke-linecap": "round" })
  );
  return svg;
}

async function deleteCurrentTicket(ticket, button) {
  if (!ticket || !isAdmin()) return;
  const stacked = button.getRootNode() instanceof ShadowRoot;
  const confirmed = await confirmAction({
    title: "Delete this ticket?",
    body: "This permanently removes the ticket, conversation, attachments, notifications, and delivery history.",
    confirmLabel: "Delete Ticket",
    danger: true,
    stacked,
    details: [
      ["Ticket", `${ticket.key || `#${ticket.id}`} / ${ticket.title || "Untitled ticket"}`],
      ["Product", ticketProductLabel(ticket)]
    ]
  });
  if (!confirmed) return;

  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    await request(`/api/tickets/${ticket.id}`, { method: "DELETE" });
    clearCommentDraft(ticket);
    state.tickets = state.tickets.filter((candidate) => candidate.id !== ticket.id);
    setSelectedTicket(null, { updateRoute: false });
    await loadTickets();
    app.syncRoute({ replace: true });
    if (stacked) els.modalHost.close();
    showAppAlert(`Ticket ${ticket.key || `#${ticket.id}`} deleted.`);
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}

function ticketProductOptions(products) {
  return products.map((product) => ({ value: String(product.id), label: productDisplayName(product) }));
}

function openTicketCreateModal() {
  const creatableProducts = state.products.filter((product) => canCreateTicket(product.id));
  if (creatableProducts.length === 0) {
    showError(new Error("Create a product before adding tickets"));
    return;
  }
  const content = el("div", { className: "ticket-create-modal" }, [
    ticketCreateFlow(creatableProducts)
  ]);
  els.modalHost.open({
    title: "New Ticket",
    content,
    submitText: "Create Ticket",
    size: "compact",
    onSubmit: async (data, form) => {
      const confirmed = await confirmTicketCreate(data, form);
      if (!confirmed) return false;
      await createTicketFromForm(data, form);
    }
  });
  const submitButton = els.modalHost.shadowRoot?.querySelector("footer .primary");
  bindTicketCreateState({ root: content, submitButton });
  const attachmentInput = content.querySelector(".attachment-input");
  if (attachmentInput) {
    bindAttachmentDropZone(content, attachmentInput, "ticket-create-drop-active");
    bindAttachmentPasteZone(content, attachmentInput);
  }
}

function confirmTicketCreate(data, form) {
  const payload = ticketCreatePayload(data);
  const files = selectedFiles(form);
  const product = currentProduct(payload.product_id);
  const details = [
    ["Product", product ? productDisplayName(product) : "Selected product"],
    ["Priority", labelize(payload.priority)],
    ["Attachments", files.length === 0 ? "None" : String(files.length)]
  ];
  if (!isCustomer()) details.splice(1, 0, ["Requester", requesterLabel(payload.requester_user_id)]);
  return confirmAction({
    title: "Create this ticket?",
    body: "The ticket will be opened and visible to the people who can access this product.",
    confirmLabel: "Create Ticket",
    stacked: true,
    details
  });
}

function ticketCreateFlow(creatableProducts) {
  const productOptions = [
    { value: "", label: "Choose product" },
    ...ticketProductOptions(creatableProducts)
  ];
  const priorityOptions = [
    { value: "", label: "Choose priority" },
    ...selectOptions(state.meta.priorities)
  ];
  const steps = [];
  const addStep = (title, content) => steps.push(ticketCreateStep(steps.length + 1, title, content));
  addStep("Product", [
    ticketSelectField("", "product_id", "", productOptions, {
      ariaLabel: "Product",
      required: true
    })
  ]);
  if (!isCustomer()) {
    addStep("Requester", [
      ticketSelectField("", "requester_user_id", String(state.user?.id || ""), requesterOptions(0), {
        ariaLabel: "Requester",
        required: true
      })
    ]);
  }
  addStep("Priority", [
    ticketSelectField("", "priority", "", priorityOptions, {
      ariaLabel: "Priority",
      required: true
    })
  ]);
  addStep("Ticket", [
    ticketTextField("", "title", "", {
      autocomplete: "off",
      className: "ticket-title-input",
      maxlength: 160,
      placeholder: "Title",
      required: true
    }),
    ticketTextareaField("", "description", "", {
      className: "ticket-description-input",
      placeholder: "Describe the request, impact, and useful context.",
      required: true,
      rows: 7
    }),
    ticketAttachmentField("", "attachments")
  ]);
  return el("div", { className: "ticket-create-flow" }, steps);
}

function ticketCreateStep(number, title, content) {
  return el("section", { className: "ticket-create-step", "data-create-step": "true" }, [
    el("span", { className: "ticket-create-step-number" }, String(number)),
    el("div", { className: "ticket-create-step-body" }, [
      el("div", { className: "ticket-create-step-head" }, [
        el("h4", {}, title)
      ]),
      el("div", { className: "ticket-create-step-content" }, content)
    ])
  ]);
}

function ticketTextField(label, name, value, options = {}) {
  const control = document.createElement("input");
  control.type = options.type || "text";
  control.name = name;
  control.value = value;
  applyTicketControlOptions(control, options);
  return ticketControlField(label, control);
}

function ticketTextareaField(label, name, value, options = {}) {
  const control = document.createElement("textarea");
  control.name = name;
  control.rows = options.rows || 4;
  control.value = value;
  applyTicketControlOptions(control, options);
  return ticketControlField(label, control);
}

function ticketSelectField(label, name, value, options, controlOptions = {}) {
  return ticketControlField(label, ticketSelectControl(name, value, options, controlOptions));
}

function ticketSelectControl(name, value, options, controlOptions = {}) {
  const control = document.createElement("select");
  control.name = name;
  for (const option of options || []) {
    control.append(new Option(option.label, option.value));
  }
  control.value = value;
  applyTicketControlOptions(control, controlOptions);
  return control;
}

function ticketControlField(label, control) {
  return el("label", { className: "ticket-form-field" }, [
    el("span", {}, label),
    control
  ]);
}

function applyTicketControlOptions(control, options) {
  control.dataset.ticketControl = "true";
  if (options.className) control.className = options.className;
  if (options.required) control.required = true;
  if (options.maxlength) control.maxLength = options.maxlength;
  if (options.minlength) control.minLength = options.minlength;
  if (options.placeholder) control.placeholder = options.placeholder;
  if (options.autocomplete) control.autocomplete = options.autocomplete;
  if (options.ariaLabel) control.setAttribute("aria-label", options.ariaLabel);
}

function ticketProperties(ticket, editable) {
  const properties = [
    ticketProperty("Title", el("strong", { className: "ticket-property-title" }, ticket.title || "Untitled ticket")),
    ticketProperty("Product", ticketProductLabel(ticket)),
    ticketProperty("Created", relativeTime(ticket.created_at)),
    ticketProperty("Updated", el("strong", { className: "ticket-property-updated" }, relativeTime(ticket.updated_at)))
  ];
  properties.push(ticketProperty("Requester", ticketRequester(ticket)));
  if (editable) {
    properties.push(
      ticketSelectProperty("Priority", "priority", ticket.priority || "normal", selectOptions(state.meta.priorities), { required: true }),
      ticketSelectProperty("Assignee", "assignee_user_id", String(ticket.assignee_user_id || ""), assigneeOptions(ticket.product_id, ticket.assignee_user_id)),
      ticketSelectProperty("Status", "status", ticket.status, selectOptions(state.meta.statuses), { required: true })
    );
  } else {
    properties.push(ticketProperty("Priority", labelize(ticket.priority)));
    if (!isCustomer()) properties.push(ticketProperty("Assignee", ticket.assignee_email || "Unassigned"));
    properties.push(ticketProperty("Status", labelize(ticket.status)));
  }
  if (isAdmin()) properties.push(ticketDeleteAction(ticket));
  return el("div", { className: "ticket-properties" }, properties);
}

function ticketProperty(label, value) {
  const content = value instanceof Node ? value : el("strong", {}, value);
  return el("div", { className: "ticket-property" }, [
    el("span", { className: "ticket-property-label" }, label),
    content
  ]);
}

function ticketSelectProperty(label, name, value, options, controlOptions = {}) {
  return el("label", { className: "ticket-property" }, [
    el("span", { className: "ticket-property-label" }, label),
    ticketSelectControl(name, value, options, controlOptions)
  ]);
}

function ticketRequester(ticket) {
  return el("span", { className: "ticket-requester" }, [
    el("strong", {}, ticket.requester_name || "Unknown"),
    el("span", {}, ticket.requester_email || "")
  ]);
}

async function confirmTicketStatusChange(ticket, status, stacked) {
  const closing = status === "closed";
  const notifyRequester = el("input", { type: "checkbox", name: "notify_requester", checked: "checked" });
  const confirmed = await confirmAction({
    title: closing ? "Close this ticket?" : "Reopen this ticket?",
    body: closing
      ? "The ticket will move to Closed. A new public reply will reopen it."
      : "The ticket will move back to Open.",
    confirmLabel: closing ? "Close Ticket" : "Reopen Ticket",
    details: [
      ["Ticket", ticket.title || "Selected ticket"],
      ["New status", closing ? "Closed" : "Open"]
    ],
    content: closing ? el("label", { className: "check" }, [notifyRequester, "Notify requester by email"]) : null,
    stacked
  });
  if (!confirmed) return null;
  return closing ? { status, notify_requester: notifyRequester.checked } : { status };
}

async function confirmTicketComment(ticket, composer) {
  const comment = commentInput(composer);
  const files = selectedFiles(composer);
  if (!comment.body && files.length === 0) return false;
  const internal = comment.visibility === "internal";
  return confirmAction({
    title: internal ? "Save this internal note?" : "Send this reply?",
    body: internal
      ? "The note will stay internal and customers will not see it."
      : "The reply will be added to the ticket conversation.",
    confirmLabel: internal ? "Save Note" : "Send Reply",
    details: [
      ["Ticket", ticket.title || "Selected ticket"],
      ["Visibility", internal ? "Internal note" : "Public reply"],
      ["Attachments", files.length === 0 ? "None" : String(files.length)]
    ]
  });
}

function ticketCreatePayload(data) {
  return {
    description: String(data.description || "").trim(),
    priority: String(data.priority || "normal").trim() || "normal",
    product_id: Number(data.product_id),
    requester_user_id: Number(data.requester_user_id) || undefined,
    title: String(data.title || "").trim()
  };
}

function ticketCreateRequestBody(payload, form) {
  const files = selectedFiles(form);
  if (files.length === 0) return JSON.stringify(payload);
  const body = new FormData();
  for (const [key, value] of Object.entries(payload)) {
    if (value !== undefined && value !== null) body.append(key, value);
  }
  for (const file of files) body.append("attachments", file);
  return body;
}

function ticketFieldPatch(ticket, { name, value }) {
  if (name === "assignee_user_id") {
    const id = Number(value);
    return id === (ticket.assignee_user_id || 0) ? null : { assignee_user_id: id };
  }
  const text = value.trim();
  return text && text !== ticket[name] ? { [name]: text } : null;
}

function commentInput(composer) {
  return {
    body: (composer.querySelector("[name='body']")?.value || "").trim(),
    visibility: composer.querySelector("[name='visibility']")?.value || "public"
  };
}

function bindTicketAutosave(form, ticket) {
  let currentTicket = ticket;
  let saveQueue = Promise.resolve();
  const controls = form.querySelectorAll("[name='title'], [name='priority'], [name='assignee_user_id']");
  const enqueueSave = (patchForTicket, statusControl = null) => {
    saveQueue = saveQueue.then(async () => {
      const latest = state.selectedTicket;
      if (latest?.id === currentTicket.id) currentTicket = latest;
      const patch = patchForTicket(currentTicket);
      if (!patch) return;
      const statusChanged = Object.hasOwn(patch, "status");
      const assigneeChanged = Object.hasOwn(patch, "assignee_user_id");
      try {
        const updated = await saveTicketPatch(currentTicket, patch);
        currentTicket = updated;
        if (statusControl) statusControl.value = updated.status;
        if (assigneeChanged && state.filters.assigneeUserId && String(updated.assignee_user_id || "") !== state.filters.assigneeUserId) {
          state.filters.assigneeUserId = "";
          renderAssigneeFilter();
        }
        if (statusChanged || assigneeChanged) {
          await loadTickets({ renderDetail: false });
        } else {
          renderTicketList();
        }
      } catch (error) {
        if (statusControl) statusControl.value = currentTicket.status;
        showError(error);
      } finally {
        if (statusControl) statusControl.disabled = false;
      }
    }).catch(showError);
  };
  for (const control of controls) {
    let timer;
    const save = () => enqueueSave((current) => {
      pendingTicketFields.delete(control);
      return ticketFieldPatch(current, control);
    });
    const onEdit = (event) => {
      // Even a change back to the original value must survive an earlier save.
      pendingTicketFields.add(control);
      window.clearTimeout(timer);
      if (event.type === "input") timer = window.setTimeout(save, TICKET_AUTOSAVE_DELAY_MS);
      else save();
    };
    if (control.tagName === "INPUT") control.addEventListener("input", onEdit);
    control.addEventListener("change", onEdit);
  }
  const statusControl = form.querySelector("[name='status']");
  statusControl?.addEventListener("change", async () => {
    const latest = state.selectedTicket;
    if (latest?.id === currentTicket.id) currentTicket = latest;
    const target = statusControl.value;
    if (target === currentTicket.status) return;
    statusControl.disabled = true;
    const patch = await confirmTicketStatusChange(
      currentTicket,
      target,
      form.getRootNode() instanceof ShadowRoot
    );
    if (!patch) {
      statusControl.value = currentTicket.status;
      statusControl.disabled = false;
      return;
    }
    enqueueSave(() => patch, statusControl);
  });
}

async function saveTicketPatch(ticket, patch) {
  const updated = await request(`/api/tickets/${ticket.id}`, { method: "PATCH", body: JSON.stringify(patch) });
  applySelectedTicketUpdate(updated, ticketConversationRevision(ticket));
  return updated;
}

function replaceTicket(updated) {
  const index = state.tickets.findIndex((ticket) => ticket.id === updated.id);
  if (index !== -1) {
    const { attachments, comments, description, status_changes, ...summary } = updated;
    state.tickets[index] = summary;
  }
  const previous = state.selectedTicket;
  if (previous?.id !== updated.id) return;
  state.selectedTicket = updated;
  syncTicketFields(previous, updated);
}

function syncTicketFields(previous, updated) {
  // Title, priority and assignment changes do not advance updated_at.
  const fields = ["title", "priority", "assignee_user_id", "assignee_email", "status", "updated_at"];
  if (fields.every((name) => previous[name] === updated[name])) return;
  const pane = els.ticketDetailPane;
  const mobileTitle = pane.querySelector(".ticket-mobile-title strong");
  if (mobileTitle) {
    mobileTitle.textContent = updated.title;
    mobileTitle.title = updated.title;
  }
  const heading = pane.querySelector(".detail-header h3");
  if (heading) heading.textContent = updated.title;
  for (const root of [pane, els.modalHost?.form]) {
    const properties = root?.querySelector(".ticket-properties");
    if (!properties) continue;
    if (!canEditTicket(updated)) {
      properties.replaceWith(ticketProperties(updated, false));
      continue;
    }
    properties.querySelector(".ticket-property-title").textContent = updated.title;
    properties.querySelector(".ticket-property-updated").textContent = relativeTime(updated.updated_at);
    for (const control of root.querySelectorAll(".ticket-title-input, .ticket-properties select")) {
      if (pendingTicketFields.has(control)) continue;
      const { name, value } = control;
      if (previous[name] !== updated[name] && value === String(previous[name] || "")) {
        control.value = String(updated[name] || "");
      }
    }
  }
}

function bindCommentComposer(form, ticket) {
  const composer = form.querySelector(".comment-form");
  if (!composer) return;
  const sendButton = composer.querySelector("[data-comment-send]");
  const body = composer.querySelector("[name='body']");
  const visibility = composer.querySelector("[name='visibility']");
  bindCommentResize(composer, body);
  let sending = false;
  const update = () => {
    sendButton.disabled = sending || (String(body.value || "").trim() === "" && selectedFiles(composer).length === 0);
  };
  body.addEventListener("input", () => {
    saveCommentDraft(ticket, composer);
    update();
  });
  visibility?.addEventListener("change", () => saveCommentDraft(ticket, composer));
  composer.querySelectorAll("input[type='file']").forEach((input) => input.addEventListener("change", () => {
    saveCommentDraft(ticket, composer);
    update();
  }));
  form.addEventListener("submit", async (event) => {
    if (event.submitter !== sendButton) return;
    event.preventDefault();
    if (sending) return;
    sending = true;
    update();
    try {
      if (!await confirmTicketComment(ticket, composer)) return;
      sendButton.setAttribute("aria-busy", "true");
      await sendTicketComment(ticket, composer);
    } catch (error) {
      showError(error);
    } finally {
      sending = false;
      sendButton.removeAttribute("aria-busy");
      update();
    }
  });
  update();
}

function bindCommentResize(composer, body) {
  const bar = composer.querySelector("[data-comment-resize]");
  const conversation = composer.previousElementSibling;
  if (!bar || !conversation) return;

  const limits = () => {
    const height = body.getBoundingClientRect().height;
    const minimum = Number.parseFloat(getComputedStyle(body).minHeight) || 72;
    const maximum = height + Math.max(0, conversation.clientHeight - 96);
    return { height, minimum, maximum };
  };
  const setARIA = (height, minimum, maximum) => {
    bar.setAttribute("aria-valuemin", String(Math.round(minimum)));
    bar.setAttribute("aria-valuemax", String(Math.round(maximum)));
    bar.setAttribute("aria-valuenow", String(Math.round(height)));
  };
  const setHeight = (height, minimum, maximum) => {
    const next = Math.round(Math.min(maximum, Math.max(minimum, height)));
    body.style.height = `${next}px`;
    setARIA(next, minimum, maximum);
  };

  requestAnimationFrame(() => {
    if (!bar.isConnected) return;
    const { height, minimum, maximum } = limits();
    setARIA(height, minimum, maximum);
  });

  bar.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const { height, minimum, maximum } = limits();
    bar.setPointerCapture(event.pointerId);
    composer.classList.add("is-resizing");

    const move = (moveEvent) => {
      setHeight(height + startY - moveEvent.clientY, minimum, maximum);
    };
    const stop = () => {
      composer.classList.remove("is-resizing");
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", stop);
      bar.removeEventListener("pointercancel", stop);
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", stop);
    bar.addEventListener("pointercancel", stop);
  });

  bar.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const { height, minimum, maximum } = limits();
    const step = event.shiftKey ? 32 : 16;
    setHeight(height + (event.key === "ArrowUp" ? step : -step), minimum, maximum);
  });
}

async function sendTicketComment(ticket, composer) {
  const comment = commentInput(composer);
  const files = selectedFiles(composer);
  if (!comment.body && files.length === 0) return;
  saveCommentDraft(ticket, composer);
  const draft = commentDraft(ticket);
  draft.idempotencyKey ||= crypto.getRandomValues(new Uint32Array(4)).join("-");
  let body = JSON.stringify(comment);
  if (files.length > 0) {
    body = new FormData();
    body.append("body", comment.body);
    body.append("visibility", comment.visibility);
    for (const file of files) body.append("attachments", file);
  }
  const updated = await request(`/api/tickets/${ticket.id}/comments`, {
    method: "POST",
    headers: { "Idempotency-Key": draft.idempotencyKey },
    body
  });
  if (commentDraft(ticket) === draft) clearCommentDraft(ticket);
  replaceTicket(updated);
  if (state.selectedTicket?.id === ticket.id) renderTicketsView();
  await loadTickets({ renderDetail: false }).catch(showError);
}

function commentDraftKey(ticket) {
  return ticket?.id ? String(ticket.id) : "";
}

function commentDraft(ticket) {
  const key = commentDraftKey(ticket);
  return key ? commentDrafts.get(key) || null : null;
}

function saveCommentDraft(ticket, composer) {
  const key = commentDraftKey(ticket);
  if (!key) return;
  const body = composer.querySelector("[name='body']")?.value || "";
  const visibility = composer.querySelector("[name='visibility']")?.value || "public";
  const files = selectedFiles(composer);
  if (String(body).trim() === "" && visibility === "public" && files.length === 0) {
    commentDrafts.delete(key);
    return;
  }
  const previous = commentDrafts.get(key);
  if (previous?.body === body && previous.visibility === visibility &&
      previous.files.length === files.length && previous.files.every((file, i) => file === files[i])) return;
  commentDrafts.set(key, { body, visibility, files });
}

function clearCommentDraft(ticket) {
  const key = commentDraftKey(ticket);
  if (key) commentDrafts.delete(key);
}

function bindTicketCreateState({ root, submitButton }) {
  const product = root.querySelector("[name='product_id']");
  const requester = root.querySelector("[name='requester_user_id']");
  const priority = root.querySelector("[name='priority']");
  const title = root.querySelector("[name='title']");
  const description = root.querySelector("[name='description']");
  const steps = Array.from(root.querySelectorAll("[data-create-step]"));
  const update = () => {
    if (requester) syncRequesterOptions(requester, Number(product?.value));
    const hasTitle = String(title?.value || "").trim() !== "";
    const hasDescription = String(description?.value || "").trim() !== "";
    let ready = true;
    const gates = [product, requester, priority].filter(Boolean);
    gates.forEach((control, index) => {
      const complete = ready && Boolean(control.value);
      updateTicketCreateStep(steps[index], { enabled: ready, active: ready && !complete, complete });
      ready = complete;
    });
    const complete = ready && hasTitle && hasDescription;
    updateTicketCreateStep(steps[gates.length], { enabled: ready, active: ready, complete });
    if (submitButton) submitButton.disabled = !complete;
  };
  root.querySelectorAll("[data-ticket-control]").forEach((control) => {
    control.addEventListener("input", update);
    control.addEventListener("change", update);
  });
  update();
}

function requesterOptions(productID) {
  const options = [
    { value: String(state.user?.id || ""), label: `${accountLabel(state.user)} (myself)` }
  ];
  for (const account of state.requesters) {
    if (account.product_id === productID) options.push({ value: String(account.user_id), label: accountLabel(account) });
  }
  return options;
}

function requesterLabel(userID) {
  if (Number(userID) === state.user?.id) return `${accountLabel(state.user)} (myself)`;
  return accountLabel(state.requesters.find((account) => account.user_id === Number(userID)));
}

function syncRequesterOptions(control, productID) {
  if (control.dataset.productId === String(productID)) return;
  const current = control.value;
  control.replaceChildren(...requesterOptions(productID).map((option) => new Option(option.label, option.value)));
  control.value = [...control.options].some((option) => option.value === current) ? current : String(state.user?.id || "");
  control.dataset.productId = String(productID);
}

function updateTicketCreateStep(step, { enabled, active, complete }) {
  if (!step) return;
  step.classList.toggle("disabled", !enabled);
  step.classList.toggle("active", enabled && active);
  step.classList.toggle("complete", complete);
  step.querySelectorAll("input, select, textarea, button").forEach((control) => {
    control.disabled = !enabled;
  });
}

function assigneeOptions(productID = null, current = 0) {
  const options = [{ value: "", label: "Unassigned" }];
  const seen = new Set([""]);
  for (const member of state.assignees) {
    if (productID && member.product_id !== productID) continue;
    const userID = String(member.user_id || "");
    if (!userID || seen.has(userID)) continue;
    seen.add(userID);
    options.push({
      value: userID,
      label: accountLabel(member)
    });
  }
  const currentID = String(current || "");
  if (currentID && !seen.has(currentID)) {
    options.push({ value: currentID, label: "Unavailable assignee" });
  }
  return options;
}

function comments(ticket) {
  const list = el("div", { className: "comment-list conversation-stream" });
  const messages = conversationMessages(ticket);
  const unreadIndex = firstUnreadMessageIndex(ticket, messages);
  messages.forEach((message, index) => {
    if (message.statusChange) {
      list.append(statusChangeRow(message));
      return;
    }
    if (index === unreadIndex) {
      list.append(unreadDivider());
    }
    const rowClasses = [
      "message-row",
      message.side === "current" ? "from-current" : "from-other",
      message.className ? `message-${message.className}` : ""
    ].filter(Boolean).join(" ");
    const row = el("div", { className: rowClasses });
    const avatar = el("span", { className: "message-avatar", title: message.author }, message.avatar);
    const item = el("article", { className: `comment message-bubble ${message.className}` });
    item.append(
      el("div", { className: "comment-head message-head" }, [
        el("span", { className: "message-head-main" }, [
          el("strong", {}, message.author)
        ]),
        el("span", { className: "comment-time" }, message.label),
        message.visibility === "internal" ? el("span", { className: "message-flag internal-flag" }, "Internal") : el("span")
      ]),
      el("p", {}, richTextNodes(message.body)),
      attachmentList(message.attachments || [])
    );
    row.append(avatar, item);
    list.append(row);
  });
  return list;
}

function conversationMessages(ticket) {
  const opener = ticket.created_by_name || "Unknown";
  const messages = [{
    author: opener,
    avatar: initials(opener),
    body: String(ticket.description || "").trim() || "No description.",
    label: conversationTimestamp(ticket.created_at),
    visibility: "public",
    attachments: ticket.attachments || [],
    createdAt: ticket.created_at,
    timelineOrder: 0,
    side: isCurrentUserMessage(ticket, { opening: true }) ? "current" : "other",
    className: "opening-message"
  }];
  for (const comment of ticket.comments || []) {
    const internal = comment.visibility === "internal";
    const author = comment.author || "Support";
    messages.push({
      author,
      avatar: initials(author),
      body: String(comment.body || "").trim() || "Attachment only",
      label: conversationTimestamp(comment.created_at),
      visibility: internal ? "internal" : "public",
      attachments: comment.attachments || [],
      createdAt: comment.created_at,
      timelineOrder: 2,
      side: isCurrentUserMessage(ticket, comment) ? "current" : "other",
      className: internal ? "internal" : ""
    });
  }
  for (const change of ticket.status_changes || []) {
    messages.push({
      statusChange: true,
      actor: change.actor_name || "Support",
      previousStatus: change.previous_status,
      currentStatus: change.current_status,
      label: conversationTimestamp(change.created_at),
      createdAt: change.created_at,
      timelineOrder: 1
    });
  }
  return messages.sort((a, b) => {
    return timestampValue(a.createdAt) - timestampValue(b.createdAt) ||
      a.timelineOrder - b.timelineOrder;
  });
}

function statusChangeRow(change) {
  const action = change.currentStatus === "closed" ? "closed the ticket" : "reopened the ticket";
  return el("div", {
    className: "conversation-status-change",
    title: change.label
  }, el("span", {}, [
    el("strong", {}, change.actor),
    ` ${action}`
  ]));
}

function conversationTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return fullDateFormatter.format(date);
}

function firstUnreadMessageIndex(ticket, messages) {
  const selectedBoundary = state.selectedTicket?.id === ticket.id ? state.selectedUnreadBoundary : null;
  if (!ticket.has_unread && selectedBoundary === null) return -1;
  const lastRead = timestampValue(selectedBoundary ?? ticket.last_read_at);
  return messages.findIndex((message) => {
    return !message.statusChange && message.side !== "current" && timestampValue(message.createdAt) > lastRead;
  });
}

function unreadDivider() {
  return el("div", {
    className: "conversation-unread-divider",
    role: "separator",
    "aria-label": "Unread messages"
  }, el("span", {}, "Unread"));
}

function timestampValue(value) {
  if (!value) return 0;
  const valueMs = Date.parse(value);
  return Number.isFinite(valueMs) ? valueMs : 0;
}

function initials(value) {
  const parts = String(value || "?").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts.slice(0, 2).map((part) => part.slice(0, 1).toUpperCase()).join("");
}

function isCurrentUserMessage(ticket, entry) {
  const userID = Number(state.user?.id || 0);
  return userID > 0 && userID === Number(entry.opening ? ticket.created_by_user_id : entry.author_user_id);
}

function commentComposer(ticket) {
  const wrap = el("div", { className: "comment-form" });
  const draft = commentDraft(ticket);
  const canReply = canReplyToTicket(ticket);
  const canNote = canAddInternalNote(ticket);
  const internalOnly = canNote && !canReply;
  const body = document.createElement("textarea");
  body.name = "body";
  body.rows = 4;
  body.className = "comment-input";
  body.dataset.ticketControl = "true";
  body.placeholder = internalOnly ? "Write an internal note" : "Write a reply";
  body.value = draft?.body || "";
  const send = el("button", {
    className: internalOnly ? "comment-send-button comment-note-button" : "comment-send-button",
    type: "submit",
    "aria-label": internalOnly ? "Add note" : "Send reply",
    "data-comment-send": "true"
  }, internalOnly ? "Add note" : el("span", { className: "send-icon", "aria-hidden": "true" }));
  const visibility = document.createElement(canReply && canNote ? "select" : "input");
  visibility.name = "visibility";
  visibility.dataset.ticketControl = "true";
  visibility.setAttribute("aria-label", "Reply visibility");
  const attachments = ticketAttachmentField("Attachments", "attachments");
  const actions = [send];
  if (canReply && canNote) {
    visibility.append(new Option("Public reply", "public"), new Option("Internal note", "internal"));
    visibility.value = draft?.visibility || "public";
    actions.unshift(commentVisibilityControl(visibility));
  } else {
    visibility.type = "hidden";
    visibility.value = internalOnly ? "internal" : "public";
    wrap.append(visibility);
  }
  const footer = el("div", { className: "comment-footer" }, [
    attachments,
    el("div", { className: "comment-actions" }, actions)
  ]);
  const resizeBar = el("div", {
    className: "comment-resize-bar",
    role: "separator",
    tabindex: "0",
    "aria-label": "Resize reply area",
    "aria-orientation": "horizontal",
    "data-comment-resize": "true"
  });
  wrap.append(resizeBar);
  if (internalOnly) {
    wrap.append(el("div", { className: "comment-audience" }, [
      el("span", { className: "message-flag internal-flag" }, "Internal note"),
      el("span", {}, "Only staff can see this")
    ]));
  }
  wrap.append(body, footer);
  const attachmentInput = attachments.querySelector(".attachment-input");
  if (attachmentInput) {
    if (draft?.files?.length) setAttachmentFiles(attachmentInput, draft.files);
    bindAttachmentDropZone(wrap, attachmentInput);
    bindAttachmentPasteZone(wrap, attachmentInput);
  }
  return wrap;
}

function commentVisibilityControl(select) {
  const icon = el("span", { className: "visibility-icon", "aria-hidden": "true" });
  const control = el("label", { className: "comment-visibility-control" }, [
    icon,
    select
  ]);
  const update = () => {
    const internal = select.value === "internal";
    control.classList.toggle("visibility-public", !internal);
    control.classList.toggle("visibility-internal", internal);
    const label = internal ? "Internal note" : "Public reply";
    icon.replaceChildren(visibilityIcon(internal ? "internal" : "public"));
    control.title = label;
    select.title = label;
  };
  select.addEventListener("change", update);
  update();
  return control;
}

function visibilityIcon(type) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("focusable", "false");
  if (type === "internal") {
    svg.append(
      svgPath("M7 10V8a5 5 0 0 1 10 0v2", { "stroke-linecap": "round" }),
      svgPath("M6.5 10h11a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 17.5 20h-11A1.5 1.5 0 0 1 5 18.5v-7A1.5 1.5 0 0 1 6.5 10Z"),
      svgPath("M12 14v2", { "stroke-linecap": "round" })
    );
    return svg;
  }
  svg.append(
    svgPath("M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6S2.5 12 2.5 12Z"),
    svgPath("M12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z")
  );
  return svg;
}

function svgPath(d, attrs = {}) {
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linejoin", "round");
  for (const [name, value] of Object.entries(attrs)) path.setAttribute(name, value);
  return path;
}

export function closeSelectedTicket() {
  setSelectedTicket(null);
  renderTicketsView();
}

export function setSelectedTicket(ticket, { updateRoute = true } = {}) {
  ticketDetailRequestID += 1;
  const previousId = state.selectedTicket?.id;
  state.selectedTicket = ticket || null;
  if (!ticket || ticket.id !== previousId) {
    state.selectedUnreadBoundary = ticket?.has_unread ? ticket.last_read_at || "" : null;
  }
  syncTicketMobileState();
  if (updateRoute) app.syncRoute();
}

export function syncTicketMobileState() {
  const open = state.view === "tickets" && Boolean(state.selectedTicket);
  els.ticketView?.classList.toggle("has-selected-ticket", open);
  document.body.classList.toggle("ticket-detail-open", open);
}
