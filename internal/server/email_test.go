package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"pappice/internal/store"
)

func TestTicketEmailsUseEventComment(t *testing.T) {
	tracker, err := store.Open(filepath.Join(t.TempDir(), "pappice.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tracker.Close() })
	staff, err := tracker.CreateFirstAdmin(store.CreateUser{Email: "staff@example.test", Password: "correct horse"})
	if err != nil {
		t.Fatal(err)
	}
	customer, err := tracker.CreateUser(store.CreateUser{Email: "customer@example.test", Password: "correct horse", Role: "customer"})
	if err != nil {
		t.Fatal(err)
	}
	products, err := tracker.ListProducts(staff)
	if err != nil {
		t.Fatal(err)
	}
	productID := products[0].ID
	if _, err := tracker.UpsertProductMember(productID, store.UpsertProductMember{UserID: customer.ID, Role: "customer"}); err != nil {
		t.Fatal(err)
	}
	app := NewServer(tracker, Options{EmailNotifications: true})
	replies := map[int64]string{staff.ID: "Staff reply", customer.ID: "Customer reply"}
	for _, test := range []struct {
		name    string
		authors []int64
	}{
		{"staff replies first", []int64{staff.ID, customer.ID}},
		{"customer replies first", []int64{customer.ID, staff.ID}},
	} {
		t.Run(test.name, func(t *testing.T) {
			ticket, err := tracker.CreateTicket(store.CreateTicket{ProductID: productID, Title: test.name, ActorUserID: customer.ID})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := tracker.SaveTicket(store.SaveTicketInput{
				TicketID: ticket.ID, ActorUserID: staff.ID, Patch: store.UpdateTicket{AssigneeUserID: &staff.ID},
			}); err != nil {
				t.Fatal(err)
			}
			if err := app.dispatchPendingEvents(context.Background(), 100); err != nil {
				t.Fatal(err)
			}
			for _, notification := range mustEmailNotifications(t, tracker, 100) {
				if err := tracker.MarkEmailSent(notification.ID); err != nil {
					t.Fatal(err)
				}
			}
			// Both replies exist before either event is processed.
			for _, author := range test.authors {
				if _, err := tracker.SaveTicket(store.SaveTicketInput{
					TicketID: ticket.ID, ActorUserID: author, Comment: &store.AddComment{Body: replies[author]},
				}); err != nil {
					t.Fatal(err)
				}
			}
			if err := app.dispatchPendingEvents(context.Background(), 100); err != nil {
				t.Fatal(err)
			}
			want := map[int64]string{staff.ID: replies[customer.ID], customer.ID: replies[staff.ID]}
			for _, notification := range mustEmailNotifications(t, tracker, 100) {
				if notification.TicketID != ticket.ID || notification.Status != "pending" {
					continue
				}
				body, ok := want[notification.UserID]
				if !ok || notification.Event != "ticket.commented" {
					t.Fatalf("unexpected notification: %+v", notification)
				}
				for _, content := range []string{notification.BodyText, notification.BodyHTML} {
					if !strings.Contains(content, body) || strings.Contains(content, replies[notification.UserID]) {
						t.Errorf("email to %s should quote %q, got:\n%s", notification.RecipientEmail, body, content)
					}
				}
				delete(want, notification.UserID)
			}
			if len(want) != 0 {
				t.Fatalf("missing reply notifications: %v", want)
			}
		})
	}
}

func TestAccountLinkEmailFollowsAccountChanges(t *testing.T) {
	tracker, err := store.Open(filepath.Join(t.TempDir(), "pappice.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = tracker.Close() })
	admin, err := tracker.CreateFirstAdmin(store.CreateUser{Email: "admin@example.test", Password: "correct horse"})
	if err != nil {
		t.Fatalf("create admin: %v", err)
	}
	user, _, token, err := tracker.CreateUserWithSetupLink(store.CreateUser{
		Email: "old@example.test",
		Role:  "staff",
		Event: store.EventContext{Enabled: true, Actor: store.EventActorFromUser(admin)},
	}, time.Hour)
	if err != nil {
		t.Fatalf("create pending user: %v", err)
	}
	newName := "Current Name"
	if _, err := tracker.UpdateUser(user.ID, store.UpdateUser{DisplayName: &newName}); err != nil {
		t.Fatalf("update pending user: %v", err)
	}
	events := mustDomainEvents(t, tracker, 10)
	if len(events) != 1 {
		t.Fatalf("domain events = %#v", events)
	}

	server := &Server{store: tracker, options: Options{EmailNotifications: true}}
	projection, err := server.domainEventProjection(events[0])
	if err != nil {
		t.Fatalf("project account event: %v", err)
	}
	if len(projection.EmailNotifications) != 1 || projection.EmailNotifications[0].UserID != user.ID ||
		projection.EmailNotifications[0].RecipientEmail != user.Email || projection.EmailNotifications[0].RecipientName != newName {
		t.Fatalf("email notifications = %#v", projection.EmailNotifications)
	}
	queued, err := tracker.EnqueueEmailNotifications(projection.EmailNotifications)
	if err != nil || len(queued) != 1 {
		t.Fatalf("queued setup email = %v, %v", queued, err)
	}
	newEmail := "new@example.test"
	if _, err := tracker.UpdateUser(user.ID, store.UpdateUser{Email: &newEmail}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := tracker.GetAccountLink(token); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("old setup link: %v", err)
	}
	claimed, err := tracker.ClaimEmailNotifications(1, time.Minute)
	if err != nil || len(claimed) != 1 {
		t.Fatalf("claim setup email = %v, %v", claimed, err)
	}
	if deliver, err := tracker.CheckEmailDelivery(claimed[0]); err != nil || deliver {
		t.Fatalf("deliver to previous address = %t, %v", deliver, err)
	}
	if queued, err := tracker.EnqueueEmailNotifications(projection.EmailNotifications); err != nil || len(queued) != 0 {
		t.Fatalf("stale projection queued after address change = %v, %v", queued, err)
	}
	projection, err = server.domainEventProjection(events[0])
	if err != nil || len(projection.EmailNotifications) != 0 {
		t.Fatalf("revoked link projected = %v, %v", projection.EmailNotifications, err)
	}
}

func TestRequesterEmailContentUsesReadableLayout(t *testing.T) {
	server := &Server{options: Options{PublicURL: "https://tracker.example.test"}}
	ticket := store.Ticket{
		Key:        "PME-1",
		ProductKey: "PME",
		Title:      "Need <help>",
		Status:     "closed",
		Comments: []store.Comment{{
			Author:     "Alice",
			Body:       "Please try the updated setup.\nIt should work now.",
			Visibility: "public",
		}},
	}

	subject, textBody, htmlBody := server.requesterEmailContent("ticket.commented", ticket, "Alice", &ticket.Comments[0])

	if subject != "[PME-1] Ticket update: Need <help>" {
		t.Fatalf("subject = %q", subject)
	}
	for _, want := range []string{
		"Alice replied to your ticket.",
		"Ticket: PME-1",
		"Status: Closed",
		"Public reply from Alice:",
		"Open ticket:\nhttps://tracker.example.test/tickets#PME-1",
		"Open Pappice to continue the conversation.",
	} {
		if !strings.Contains(textBody, want) {
			t.Fatalf("text body missing %q:\n%s", want, textBody)
		}
	}
	for _, want := range []string{
		"Pappice customer support",
		"Need &lt;help&gt;",
		"Public reply",
		"from Alice",
		`href="https://tracker.example.test/tickets#PME-1"`,
		">Open ticket</a>",
		`<table role="presentation"`,
		"Please try the updated setup.<br>It should work now.",
	} {
		if !strings.Contains(htmlBody, want) {
			t.Fatalf("html body missing %q:\n%s", want, htmlBody)
		}
	}
	if strings.Contains(htmlBody, "Need <help>") {
		t.Fatalf("html body did not escape title:\n%s", htmlBody)
	}
}

func TestTicketEmailContentUsesReadableLayout(t *testing.T) {
	server := &Server{options: Options{PublicURL: "https://tracker.example.test/"}}
	ticket := store.Ticket{
		Key:           "PME-2",
		ProductKey:    "PME",
		ProductName:   "Pappice",
		Title:         "Cannot sign in",
		Description:   "Login fails after password reset.",
		Status:        "open",
		Priority:      "urgent",
		AssigneeEmail: "dev@example.test",
		RequesterName: "Customer",
	}
	actor := store.EventActor{DisplayName: "Paolo", Email: "paolo@example.test"}

	subject, textBody, htmlBody := server.ticketEmailContent("ticket.assigned", ticket, actor, nil)

	if subject != "[PME-2] Ticket update: Cannot sign in" {
		t.Fatalf("subject = %q", subject)
	}
	for _, want := range []string{
		"Paolo assigned PME-2.",
		"Product: Pappice",
		"Priority: urgent",
		"Description:\nLogin fails after password reset.",
		"Open ticket:\nhttps://tracker.example.test/tickets#PME-2",
	} {
		if !strings.Contains(textBody, want) {
			t.Fatalf("text body missing %q:\n%s", want, textBody)
		}
	}
	for _, want := range []string{
		"Pappice staff notification",
		"Pappice",
		"Login fails after password reset.",
		`href="https://tracker.example.test/tickets#PME-2"`,
		">Open ticket</a>",
	} {
		if !strings.Contains(htmlBody, want) {
			t.Fatalf("html body missing %q:\n%s", want, htmlBody)
		}
	}
}

func TestAdminProductTicketCommentAndNotificationFlow(t *testing.T) {
	tracker, server, client := newTestServer(t, Options{EmailNotifications: true})
	adminCookie, adminCSRF := setupAdmin(t, client, server.URL)

	resp, body := doJSON(t, client, http.MethodPost, server.URL+"/api/products", map[string]any{
		"key":         "OPS",
		"name":        "Operations",
		"description": "Ops product",
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusCreated)
	productID := decodeInt64(t, body, "id")

	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/products/"+itoa(productID), map[string]any{
		"name":        "Operations Desk",
		"description": "Client operations",
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	if got := decodeString(t, body, "name"); got != "Operations Desk" {
		t.Fatalf("product name = %q body=%s", got, body)
	}
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/products/"+itoa(productID), nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)

	devID := createUser(t, client, server.URL, adminCookie, adminCSRF, map[string]any{
		"password": "correct horse",
		"email":    "dev@example.test",
		"role":     "staff",
	})
	customerID := createUser(t, client, server.URL, adminCookie, adminCSRF, map[string]any{
		"password": "correct horse",
		"email":    "customer@example.test",
		"role":     "customer",
	})
	disabledID := createUser(t, client, server.URL, adminCookie, adminCSRF, map[string]any{
		"password": "correct horse",
		"email":    "disabled@example.test",
		"role":     "staff",
	})
	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/users/"+itoa(disabledID), map[string]any{"disabled": true}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	resp, body = doJSON(t, client, http.MethodDelete, server.URL+"/api/users/"+itoa(disabledID), nil, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/users", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)

	addProductMember(t, client, server.URL, adminCookie, adminCSRF, productID, devID, "staff")
	addProductMember(t, client, server.URL, adminCookie, adminCSRF, productID, customerID, "customer")
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/products/"+itoa(productID)+"/members", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if !bytes.Contains(body, []byte("staff")) || !bytes.Contains(body, []byte("customer")) {
		t.Fatalf("members missing roles: %s", body)
	}

	resp, body = doJSON(t, client, http.MethodPost, server.URL+"/api/tickets", map[string]any{
		"product_id":  productID,
		"title":       "Dashboard fails",
		"description": "The dashboard cannot load",
		"priority":    "high",
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusCreated)
	ticketID := decodeInt64(t, body, "id")
	ticketKey := decodeString(t, body, "key")
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/tickets/key/"+ticketKey, nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if decodeInt64(t, body, "id") != ticketID {
		t.Fatalf("ticket by key returned wrong ticket: %s", body)
	}

	customerCookie, customerCSRF := loginUser(t, client, server.URL, "customer", "correct horse")
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/tickets/"+itoa(ticketID), nil, customerCookie, "", "")
	requireStatus(t, resp, body, http.StatusNotFound)

	devCookie, devCSRF := loginUser(t, client, server.URL, "dev", "correct horse")
	resp, body = doJSON(t, client, http.MethodPost, server.URL+"/api/tickets/"+itoa(ticketID)+"/comments", map[string]any{
		"body":       "I can reproduce this",
		"visibility": "public",
	}, devCookie, devCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusCreated)
	resp, body = doJSON(t, client, http.MethodPost, server.URL+"/api/tickets/"+itoa(ticketID)+"/comments", map[string]any{
		"body":       "Customer tries an internal note",
		"visibility": "internal",
	}, customerCookie, customerCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusNotFound)
	resp, body = doJSON(t, client, http.MethodPost, server.URL+"/api/tickets/"+itoa(ticketID)+"/comments", map[string]any{
		"body":       "Internal triage",
		"visibility": "internal",
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusCreated)

	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/tickets/"+itoa(ticketID), map[string]any{
		"assignee_user_id": devID,
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/tickets?product_id="+itoa(productID)+"&status=open&assignee_user_id="+itoa(devID)+"&q=dashboard", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if !bytes.Contains(body, []byte("Dashboard fails")) {
		t.Fatalf("filtered tickets missing ticket: %s", body)
	}
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/tickets/"+itoa(ticketID), nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if !bytes.Contains(body, []byte("Internal triage")) || !bytes.Contains(body, []byte(`"visibility":"internal"`)) {
		t.Fatalf("ticket body missing internal note: %s", body)
	}
	waitForDomainEvents(t, tracker)
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/email-notifications", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if !bytes.Contains(body, []byte("ticket.assigned")) ||
		!bytes.Contains(body, []byte("Ticket update")) ||
		!bytes.Contains(body, []byte("dev@example.test")) {
		t.Fatalf("email outbox missing grouped update notification: %s", body)
	}
}

func TestEmailNotificationAdminTools(t *testing.T) {
	tracker, server, client := newTestServer(t, Options{EmailNotifications: true})
	adminCookie, adminCSRF := setupAdmin(t, client, server.URL)

	resp, body := doJSON(t, client, http.MethodPost, server.URL+"/api/email-notifications/test", map[string]any{}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusCreated)
	var created struct {
		Notification store.EmailNotification `json:"notification"`
	}
	if err := json.Unmarshal(body, &created); err != nil {
		t.Fatalf("decode test email: %v", err)
	}
	if created.Notification.ID == 0 || created.Notification.Event != "email.test" || created.Notification.RecipientEmail != "admin@example.test" {
		t.Fatalf("test email notification = %#v", created.Notification)
	}

	if err := tracker.MarkEmailFailed(created.Notification.ID, errors.New("smtp unavailable"), 1); err != nil {
		t.Fatalf("mark test email failed: %v", err)
	}
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/email-notifications", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if !bytes.Contains(body, []byte(`"failed":1`)) || !bytes.Contains(body, []byte("smtp unavailable")) {
		t.Fatalf("email outbox missing failed overview: %s", body)
	}

	resp, body = doJSON(t, client, http.MethodPost, server.URL+"/api/email-notifications/"+itoa(created.Notification.ID)+"/retry", nil, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	var retried struct {
		Notification store.EmailNotification `json:"notification"`
	}
	if err := json.Unmarshal(body, &retried); err != nil {
		t.Fatalf("decode retried email: %v", err)
	}
	if retried.Notification.Status != "pending" || retried.Notification.Attempts != 0 || retried.Notification.LastError != "" {
		t.Fatalf("retried notification = %#v", retried.Notification)
	}
}

func TestTicketSaveGroupsPatchAndCommentEmail(t *testing.T) {
	tracker, server, client := newTestServer(t, Options{EmailNotifications: true})
	adminCookie, adminCSRF := setupAdmin(t, client, server.URL)

	resp, body := doJSON(t, client, http.MethodGet, server.URL+"/api/products", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	productID := decodeFirstProductID(t, body)

	devID := createUser(t, client, server.URL, adminCookie, adminCSRF, map[string]any{
		"password": "correct horse",
		"email":    "dev@example.test",
		"role":     "staff",
	})
	addProductMember(t, client, server.URL, adminCookie, adminCSRF, productID, devID, "staff")

	resp, body = doJSON(t, client, http.MethodPost, server.URL+"/api/tickets", map[string]any{
		"product_id":  productID,
		"title":       "Grouped save",
		"description": "Needs one email",
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusCreated)
	ticketID := decodeInt64(t, body, "id")

	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/tickets/"+itoa(ticketID), map[string]any{
		"status":           "closed",
		"assignee_user_id": devID,
		"comment": map[string]any{
			"body":       "This should roll back",
			"visibility": "private",
		},
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusBadRequest)
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/tickets/"+itoa(ticketID), nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if bytes.Contains(body, []byte("This should roll back")) || bytes.Contains(body, []byte(`"status":"closed"`)) {
		t.Fatalf("failed grouped save was not rolled back: %s", body)
	}

	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/tickets/"+itoa(ticketID), map[string]any{
		"status":           "closed",
		"assignee_user_id": devID,
		"comment": map[string]any{
			"body":       "Taking this now",
			"visibility": "public",
		},
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	if !bytes.Contains(body, []byte("Taking this now")) || !bytes.Contains(body, []byte(`"status":"closed"`)) {
		t.Fatalf("grouped ticket save response = %s", body)
	}

	waitForDomainEvents(t, tracker)
	resp, body = doJSON(t, client, http.MethodGet, server.URL+"/api/email-notifications", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	if !bytes.Contains(body, []byte("ticket.updated")) ||
		!bytes.Contains(body, []byte("Ticket update")) ||
		!bytes.Contains(body, []byte("dev@example.test")) ||
		!bytes.Contains(body, []byte("Taking this now")) {
		t.Fatalf("email outbox missing grouped ticket update: %s", body)
	}
}

func TestTicketPatchRequesterEmailChoice(t *testing.T) {
	tracker, server, client := newTestServer(t, Options{EmailNotifications: true, NotificationDelay: time.Hour})
	cookie, csrf := setupAdmin(t, client, server.URL)
	resp, body := doJSON(t, client, http.MethodGet, server.URL+"/api/products", nil, cookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	productID := decodeFirstProductID(t, body)
	assigneeID := createUser(t, client, server.URL, cookie, csrf, map[string]any{
		"email": "assignee@example.test", "password": "correct horse", "role": "staff",
	})
	addProductMember(t, client, server.URL, cookie, csrf, productID, assigneeID, "staff")
	if _, err := tracker.CreateWebhook(store.CreateWebhook{
		Name: "Updates", URL: "https://example.test/hook", Events: []string{"ticket.updated"},
	}); err != nil {
		t.Fatal(err)
	}

	for _, role := range []string{"customer", "staff"} {
		requesterID := createUser(t, client, server.URL, cookie, csrf, map[string]any{
			"email": role + "@example.test", "password": "correct horse", "role": role,
		})
		addProductMember(t, client, server.URL, cookie, csrf, productID, requesterID, role)
		requesterCookie, requesterCSRF := loginUser(t, client, server.URL, role, "correct horse")
		for _, test := range []struct {
			name      string
			notify    any
			multipart bool
		}{
			{"default", nil, false},
			{"enabled", true, false},
			{"disabled", false, false},
			{"multipart disabled", false, true},
		} {
			t.Run(role+"/"+test.name, func(t *testing.T) {
				resp, body := doJSON(t, client, http.MethodPost, server.URL+"/api/tickets", map[string]any{
					"product_id": productID, "title": "Email choice",
				}, requesterCookie, requesterCSRF, server.URL)
				requireStatus(t, resp, body, http.StatusCreated)
				ticketID := decodeInt64(t, body, "id")
				waitForDomainEvents(t, tracker)
				for _, notification := range mustEmailNotifications(t, tracker, 100) {
					if notification.TicketID == ticketID {
						if err := tracker.MarkEmailSent(notification.ID); err != nil {
							t.Fatal(err)
						}
					}
				}
				url := server.URL + "/api/tickets/" + itoa(ticketID)
				if test.multipart {
					resp, body = doMultipart(t, client, http.MethodPatch, url, map[string]string{
						"status": "closed", "assignee_user_id": itoa(assigneeID), "notify_requester": "false",
					}, nil, cookie, csrf, server.URL)
				} else {
					patch := map[string]any{"status": "closed", "assignee_user_id": assigneeID}
					if test.notify != nil {
						patch["notify_requester"] = test.notify
					}
					resp, body = doJSON(t, client, http.MethodPatch, url, patch, cookie, csrf, server.URL)
				}
				requireStatus(t, resp, body, http.StatusOK)
				if decodeString(t, body, "status") != "closed" {
					t.Fatalf("ticket was not closed: %s", body)
				}
				waitForDomainEvents(t, tracker)
				recipients := make(map[int64]int)
				for _, notification := range mustEmailNotifications(t, tracker, 100) {
					if notification.TicketID == ticketID && notification.Status == "pending" {
						recipients[notification.UserID]++
					}
				}
				wantRequester := 1
				if test.notify == false {
					wantRequester = 0
				}
				if recipients[requesterID] != wantRequester || recipients[assigneeID] != 1 {
					t.Fatalf("email recipients = %v, want requester %d: %d, assignee %d: 1", recipients, requesterID, wantRequester, assigneeID)
				}
				for _, event := range mustDomainEvents(t, tracker, 100) {
					if event.TicketID == ticketID && event.Type == "ticket.updated" {
						projection, err := server.Config.Handler.(*Server).domainEventProjection(event)
						if err != nil || projection.Audit == nil || len(projection.WebhookNotifications) != 1 {
							t.Fatalf("closure audit/webhook projection = %+v, err = %v", projection, err)
						}
						return
					}
				}
				t.Fatal("missing ticket update event")
			})
		}
	}
}

func TestRequesterNotificationPolicy(t *testing.T) {
	tracker, server, client := newTestServer(t, Options{
		EmailNotifications: true,
		PublicURL:          "https://tracker.example.test",
	})
	adminCookie, adminCSRF := setupAdmin(t, client, server.URL)

	resp, body := doJSON(t, client, http.MethodGet, server.URL+"/api/products", nil, adminCookie, "", "")
	requireStatus(t, resp, body, http.StatusOK)
	productID := decodeFirstProductID(t, body)

	devID := createUser(t, client, server.URL, adminCookie, adminCSRF, map[string]any{
		"password": "correct horse",
		"email":    "dev@example.test",
		"role":     "staff",
	})
	customerID := createUser(t, client, server.URL, adminCookie, adminCSRF, map[string]any{
		"display_name": "Customer",
		"email":        "customer@example.test",
		"password":     "correct horse",
		"role":         "customer",
	})
	addProductMember(t, client, server.URL, adminCookie, adminCSRF, productID, devID, "staff")
	addProductMember(t, client, server.URL, adminCookie, adminCSRF, productID, customerID, "customer")

	customerCookie, customerCSRF := loginUser(t, client, server.URL, "customer", "correct horse")
	createTicket := func(title string) int64 {
		t.Helper()
		resp, body := doJSON(t, client, http.MethodPost, server.URL+"/api/tickets", map[string]any{
			"product_id":  productID,
			"title":       title,
			"description": "Customer needs help",
		}, customerCookie, customerCSRF, server.URL)
		requireStatus(t, resp, body, http.StatusCreated)
		return decodeInt64(t, body, "id")
	}

	internalChangeID := createTicket("Internal-only change")
	notification := requireNotificationForTicketEmail(t, tracker, internalChangeID, "customer@example.test")
	if notification.Event != "ticket.created" {
		t.Fatalf("initial requester notification = %#v", notification)
	}

	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/tickets/"+itoa(internalChangeID), map[string]any{
		"priority":         "urgent",
		"assignee_user_id": devID,
		"comment": map[string]any{
			"body":       "Internal triage details",
			"visibility": "internal",
		},
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	notification = requireNotificationForTicketEmail(t, tracker, internalChangeID, "customer@example.test")
	if notification.Event != "ticket.created" || strings.Contains(notification.BodyText, "Internal triage details") {
		t.Fatalf("internal-only change should not notify requester: %#v", notification)
	}

	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/tickets/"+itoa(internalChangeID), map[string]any{
		"status": "closed",
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	notification = requireNotificationForTicketEmail(t, tracker, internalChangeID, "customer@example.test")
	if notification.Event != "ticket.updated" || !strings.Contains(notification.BodyText, "Status: Closed") {
		t.Fatalf("closed status should notify requester: %#v", notification)
	}

	publicReplyID := createTicket("Grouped public reply")
	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/tickets/"+itoa(publicReplyID), map[string]any{
		"assignee_user_id": devID,
		"comment": map[string]any{
			"body":       "Visible staff reply",
			"visibility": "public",
		},
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	notification = requireNotificationForTicketEmail(t, tracker, publicReplyID, "customer@example.test")
	if notification.Event != "ticket.commented" ||
		!strings.Contains(notification.BodyText, "Visible staff reply") ||
		strings.Contains(notification.BodyText, "Status: Closed") {
		t.Fatalf("public reply should be the requester-facing event: %#v", notification)
	}

	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/users/"+itoa(customerID), map[string]any{
		"disabled": true,
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	resp, body = doJSON(t, client, http.MethodPatch, server.URL+"/api/tickets/"+itoa(publicReplyID), map[string]any{
		"status": "closed",
	}, adminCookie, adminCSRF, server.URL)
	requireStatus(t, resp, body, http.StatusOK)
	for _, notification := range mustEmailNotifications(t, tracker, 100) {
		if notification.TicketID == publicReplyID && notification.UserID == customerID {
			t.Fatalf("disabled requester notification = %#v", notification)
		}
	}
}
