// Registration page: create an account, then confirm it with the emailed code.
//
// The page has two steps. Opening register.html?step=confirm&email=... goes
// straight to step 2; the login page links here that way when someone tries to
// log in before confirming.

import { signUp, confirmSignUp, resendCode, friendlyError } from "./auth.js";

// Same rules as the Cognito user pool's password policy, checked here first so
// the user gets instant feedback.
const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/;

const signupStep = document.getElementById("signup-step");
const confirmStep = document.getElementById("confirm-step");
const signupForm = document.getElementById("signup-form");
const confirmForm = document.getElementById("confirm-form");
const signupMessage = document.getElementById("signup-message");
const confirmMessage = document.getElementById("confirm-message");
const resendButton = document.getElementById("resend-code");

// The email being confirmed, kept between steps.
let pendingEmail = "";

// Shows a message box; type is "error", "success" or "info".
function show(box, text, type = "error") {
  box.className = `message message-${type}`;
  box.textContent = text;
}

function clear(box) {
  box.textContent = "";
}

// Disables a form's submit button while a request is running, so it can't be
// sent twice.
function setBusy(form, busy, busyText) {
  const button = form.querySelector('button[type="submit"]');
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = busyText;
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
  }
  button.disabled = busy;
}

function showConfirmStep(email) {
  pendingEmail = email;
  document.getElementById("confirm-email").textContent = email;
  signupStep.hidden = true;
  confirmStep.hidden = false;
  document.getElementById("confirm-code").focus();
}

signupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clear(signupMessage);

  const email = signupForm.email.value.trim();
  const password = signupForm.password.value;
  const confirm = signupForm.confirm.value;

  if (!signupForm.email.checkValidity() || email === "") {
    return show(signupMessage, "Enter a valid email address.");
  }
  if (!PASSWORD_RULE.test(password)) {
    return show(signupMessage, "Password must be at least 8 characters and include an upper case letter, a lower case letter and a number.");
  }
  if (password !== confirm) {
    return show(signupMessage, "The passwords don't match.");
  }

  setBusy(signupForm, true, "Creating account…");
  try {
    await signUp(email, password);
    showConfirmStep(email.toLowerCase());
    show(confirmMessage, "Account created. The code may take a minute to arrive; check your spam folder too.", "info");
  } catch (err) {
    show(signupMessage, friendlyError(err));
  } finally {
    setBusy(signupForm, false);
  }
});

confirmForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clear(confirmMessage);

  const code = confirmForm.code.value.trim();
  if (!/^\d{6}$/.test(code)) {
    return show(confirmMessage, "Enter the 6-digit code from the email.");
  }

  setBusy(confirmForm, true, "Confirming…");
  try {
    await confirmSignUp(pendingEmail, code);
    // Account is ready; the login page shows a success message.
    location.href = `login.html?confirmed=1&email=${encodeURIComponent(pendingEmail)}`;
  } catch (err) {
    show(confirmMessage, friendlyError(err));
    setBusy(confirmForm, false);
  }
});

resendButton.addEventListener("click", async () => {
  clear(confirmMessage);
  resendButton.disabled = true;
  try {
    await resendCode(pendingEmail);
    show(confirmMessage, `A new code was sent to ${pendingEmail}.`, "success");
  } catch (err) {
    show(confirmMessage, friendlyError(err));
  } finally {
    // Brief pause before allowing another resend, to avoid hitting Cognito's
    // email limit by repeated clicks.
    setTimeout(() => (resendButton.disabled = false), 30000);
  }
});

// Arriving from the login page with an unconfirmed account: skip to step 2.
const params = new URLSearchParams(location.search);
if (params.get("step") === "confirm" && params.get("email")) {
  showConfirmStep(params.get("email").trim().toLowerCase());
  show(confirmMessage, "Enter the code from your registration email, or use Resend code.", "info");
}
