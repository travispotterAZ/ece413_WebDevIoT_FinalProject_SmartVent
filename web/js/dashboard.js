// Dashboard page.
//
// For now this only enforces the login requirement. Node cards, polling and
// controls are added next (see docs/WEB_PLAN.md).

import { requireLogin } from "./auth.js";

const session = await requireLogin(); // redirects to login.html if not logged in
const email = session.getIdToken().payload.email;

document.getElementById("dashboard-status").textContent =
  `Logged in as ${email}. Your nodes will appear here.`;
