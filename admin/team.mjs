import { api, ApiError } from "./api.mjs";
import { errorMessage } from "./login.mjs";
import { button, el } from "./panel.mjs";

/** @typedef {import("./api.mjs").StaffProfile & {disabled_at: string | null, name?: string}} StaffMember */
/** @typedef {{id: string, url: string, topic_filter: string, description: string | null}} StaffWebhook */

/** @param {HTMLElement} main @param {import("./api.mjs").StaffProfile} profile @param {() => void} onExpired */
export function renderTeam(main, profile, onExpired) {
  const template = document.querySelector("#team-template");
  if (!(template instanceof HTMLTemplateElement)) return;
  main.append(template.content.cloneNode(true));
  const form = main.querySelector("form");
  const members = main.querySelector("tbody");
  const feedback = main.querySelector("p[role=status]");
  if (!form || !members || !(feedback instanceof HTMLParagraphElement)) return;
  const webhookReviews = el("div");
  feedback.after(webhookReviews);

  /** @param {unknown} cause */
  function showFailure(cause) {
    if (!feedback) return;
    if (cause instanceof ApiError) {
      if (cause.status === 401) return onExpired();
      if (cause.code === "GH-STAFF-001") {
        feedback.textContent = "Diese E-Mail-Adresse ist bereits im Team eingetragen.";
        return;
      }
      if (cause.code === "GH-STAFF-002") {
        feedback.textContent = "Du kannst dein eigenes Konto nicht sperren.";
        return;
      }
    }
    feedback.textContent = errorMessage(cause);
  }

  async function refresh() {
    if (!members) return;
    /** @type {{data: StaffMember[]}} */
    const result = await api("/v1/staff");
    members.replaceChildren();
    if (result.data.length === 0) {
      const cell = members.insertRow().insertCell();
      cell.colSpan = 4;
      cell.textContent = "Noch keine Einträge. Lade ein Teammitglied über das Formular ein.";
      return;
    }
    for (const member of result.data) {
      const row = members.insertRow();
      row.insertCell().textContent = member.email;
      row.insertCell().textContent = member.role === "owner" ? "Inhaber" : "Mitarbeiter";
      row.insertCell().textContent = member.disabled_at ? "Gesperrt" : "Aktiv";
      const action = row.insertCell();
      if (member.disabled_at) continue;
      const block = document.createElement("button");
      block.type = "button";
      block.textContent = "Sperren";
      block.setAttribute("aria-label", `${member.email} sperren`);
      block.disabled = member.id === profile.id;
      if (block.disabled) action.append("Eigenes Konto");
      else action.append(block);
      block.addEventListener("click", () => {
        const name = member.name ?? member.email.split("@")[0];
        if (!window.confirm(`${name} (${member.email}) wirklich sperren?`)) return;
        void run(block, async () => {
          await api("/v1/staff/" + encodeURIComponent(member.id), { method: "DELETE" });
          void reviewWebhooks(member);
          return `${member.email} wurde gesperrt.`;
        });
      });
    }
  }

  /** @param {StaffMember} member */
  async function reviewWebhooks(member) {
    const review = el("section");
    review.className = "sourcing-card webhook-review";
    const heading = el("h2", `Webhooks von ${member.email}`);
    heading.id = `webhooks-${member.id}`;
    heading.tabIndex = -1;
    review.setAttribute("aria-labelledby", heading.id);
    const status = el("p");
    status.setAttribute("role", "status");
    const retry = button("Webhooks erneut laden");
    const list = el("ul");
    review.append(heading, status, retry, list);

    async function load() {
      retry.disabled = true;
      try {
        /** @type {{items: StaffWebhook[]}} */
        const { items } = await api(`/v1/staff/${encodeURIComponent(member.id)}/webhooks`);
        if (!webhookReviews.isConnected || !items.length) {
          review.remove();
          return;
        }
        retry.hidden = true;
        status.textContent = "Diese Webhooks bleiben nach der Sperre aktiv. Wähle für jeden Eintrag, ob er bleiben soll.";
        for (const webhook of items) {
          const row = el("li");
          const title = webhook.description || webhook.url;
          const keep = button("Behalten");
          const remove = button("Löschen");
          keep.setAttribute("aria-label", `Behalten: ${title}`);
          remove.setAttribute("aria-label", `Löschen: ${title}`);
          row.append(el("strong", title));
          if (title !== webhook.url) row.append(el("div", webhook.url));
          row.append(el("div", `Ereignisse: ${webhook.topic_filter}`), keep, remove);
          list.append(row);

          /** @param {string} message */
          function finish(message) {
            row.remove();
            const next = list.querySelector("button");
            if (next) {
              status.textContent = message;
              next.focus();
            } else {
              review.remove();
              if (feedback instanceof HTMLParagraphElement) {
                feedback.textContent = message;
                feedback.tabIndex = -1;
                feedback.focus();
              }
            }
          }

          keep.addEventListener("click", () => finish(`„${title}“ bleibt aktiv.`));
          remove.addEventListener("click", async () => {
            if (!window.confirm(`Webhook „${title}“ wirklich löschen? Es werden keine weiteren Ereignisse an dieses Ziel gesendet.`)) return;
            keep.disabled = remove.disabled = true;
            try {
              await api(`/v1/webhooks/${encodeURIComponent(webhook.id)}`, { method: "DELETE" });
              if (review.isConnected) finish(`„${title}“ wurde gelöscht.`);
            } catch (cause) {
              if (!review.isConnected) return;
              if (cause instanceof ApiError && cause.status === 401) return onExpired();
              status.textContent = `„${title}“ konnte nicht gelöscht werden. ${errorMessage(cause)}`;
              keep.disabled = remove.disabled = false;
              remove.focus();
            }
          });
        }
      } catch (cause) {
        if (!webhookReviews.isConnected) return;
        if (cause instanceof ApiError && cause.status === 401) return onExpired();
        status.textContent = `Das Konto ist gesperrt. Die Webhooks konnten nicht geladen werden. ${errorMessage(cause)}`;
        retry.disabled = false;
      }
      if (!review.isConnected) webhookReviews.append(review);
      heading.focus();
    }

    retry.addEventListener("click", () => void load());
    await load();
  }

  /** @param {HTMLButtonElement} button @param {() => Promise<string>} action */
  async function run(button, action) {
    if (!feedback) return;
    button.disabled = true;
    feedback.textContent = "";
    try {
      feedback.textContent = await action();
      await refresh();
    } catch (cause) {
      showFailure(cause);
    } finally {
      button.disabled = false;
    }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!(event.submitter instanceof HTMLButtonElement)) return;
    const fields = new FormData(form);
    void run(event.submitter, async () => {
      const email = String(fields.get("email") ?? "").trim();
      await api("/v1/staff", { method: "POST", body: { email, role: fields.get("role") } });
      form.reset();
      return `${email} kann jetzt einen Anmeldecode anfordern.`;
    });
  });
  if (feedback) feedback.textContent = "Team wird geladen …";
  void refresh().then(() => { if (feedback) feedback.textContent = ""; }, showFailure);
}
