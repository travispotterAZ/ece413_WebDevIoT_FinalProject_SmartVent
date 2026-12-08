// Login page.
//
// After logging in, the user goes to the page in ?next= (only pages on the
// allowed list in auth.js) or to the dashboard.

import { signIn, getSession, nextPageAfterLogin, friendlyError } from "./auth.js";

const form = document.getElementById("login-form");
const message = document.getElementById("login-message");
const submit = form.querySelector('button[type="submit"]');
const params = new URLSearchParams(location.search);

// Shows a message; type is "error", "success" or "info". Optional link is
// added after the text (used to send unconfirmed users to the code step).
function show(text, type = "error", link) {
  message.className = `message message-${type}`;
  message.textContent = text;
  if (link) {
    const a = document.createElement("a");
    a.href = link.href;
    a.textContent = link.text;
    message.append(" ", a);
  }
}

// Already logged in: no need to show the form.
getSession().then((session) => {
  if (session) location.replace(nextPageAfterLogin());
});

// Pre-fill the email and show a status from the page that sent us here.
if (params.get("email")) form.email.value = params.get("email");
if (params.get("confirmed") === "1") {
  show("Your account is confirmed. Log in to continue.", "success");
  form.password.focus();
} else if (params.get("next")) {
  show("Please log in to see that page.", "info");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  message.textContent = "";

  const email = form.email.value.trim();
  const password = form.password.value;
  if (email === "" || password === "") {
    return show("Enter your email and password.");
  }

  submit.disabled = true;
  submit.textContent = "Logging in…";
  try {
    await signIn(email, password);
    location.href = nextPageAfterLogin();
  } catch (err) {
    if ((err.code || err.name) === "UserNotConfirmedException") {
      show(friendlyError(err), "error", {
        href: `register.html?step=confirm&email=${encodeURIComponent(email.toLowerCase())}`,
        text: "Enter code",
      });
    } else {
      show(friendlyError(err));
    }
    submit.disabled = false;
    submit.textContent = "Log in";
  }
});
