// Cognito sign-up, login and session handling for SmartVent.
//
// Wraps the callback-style amazon-cognito-identity-js library (loaded as the
// global AmazonCognitoIdentity by a <script> tag on each page) in functions
// that return Promises. The library signs in with SRP, so the password itself
// is never sent to AWS, and it keeps the session in localStorage.

import { CONFIG } from "./config.js";

const Cognito = window.AmazonCognitoIdentity;

const userPool = new Cognito.CognitoUserPool({
  UserPoolId: CONFIG.userPoolId,
  ClientId: CONFIG.appClientId,
});

// Pages a login may send the user back to. Limiting "next" to this list stops
// a crafted link like login.html?next=https://evil.example from redirecting
// users to another site after they log in.
const SAFE_NEXT_PAGES = new Set(["dashboard.html"]);

// Cognito usernames are the email address; normalise it so "A@x.com " and
// "a@x.com" are the same account.
function normaliseEmail(email) {
  return String(email).trim().toLowerCase();
}

function cognitoUser(email) {
  return new Cognito.CognitoUser({ Username: normaliseEmail(email), Pool: userPool });
}

// Creates an account. Cognito then emails a 6-digit confirmation code.
export function signUp(email, password) {
  const address = normaliseEmail(email);
  const attributes = [new Cognito.CognitoUserAttribute({ Name: "email", Value: address })];
  return new Promise((resolve, reject) => {
    userPool.signUp(address, password, attributes, null, (err, result) =>
      err ? reject(err) : resolve(result)
    );
  });
}

// Confirms an account with the code from the email.
export function confirmSignUp(email, code) {
  return new Promise((resolve, reject) => {
    cognitoUser(email).confirmRegistration(String(code).trim(), true, (err, result) =>
      err ? reject(err) : resolve(result)
    );
  });
}

// Emails a new confirmation code.
export function resendCode(email) {
  return new Promise((resolve, reject) => {
    cognitoUser(email).resendConfirmationCode((err, result) =>
      err ? reject(err) : resolve(result)
    );
  });
}

// Logs in. On success the library stores the tokens in localStorage.
export function signIn(email, password) {
  const user = cognitoUser(email);
  const details = new Cognito.AuthenticationDetails({
    Username: normaliseEmail(email),
    Password: password,
  });
  return new Promise((resolve, reject) => {
    user.authenticateUser(details, {
      onSuccess: resolve,
      onFailure: reject,
      // Accounts made by an administrator must choose a new password first.
      // Users who register themselves never reach this.
      newPasswordRequired: () =>
        reject({ code: "NewPasswordRequired", message: "This account needs a new password. Ask the site owner to reset it." }),
    });
  });
}

// Logs out on this browser by clearing the stored session.
export function signOut() {
  const user = userPool.getCurrentUser();
  if (user) user.signOut();
}

// Returns the current valid session, or null if nobody is logged in.
// getSession() refreshes an expired ID token automatically using the
// refresh token, so callers always get a usable token while the session lasts.
export function getSession() {
  const user = userPool.getCurrentUser();
  if (!user) return Promise.resolve(null);
  return new Promise((resolve) => {
    user.getSession((err, session) => resolve(!err && session?.isValid() ? session : null));
  });
}

// Returns the ID token to send as "Authorization: Bearer <token>", or null.
export async function getIdToken() {
  const session = await getSession();
  return session ? session.getIdToken().getJwtToken() : null;
}

// Returns the logged-in user's email address, or null.
export async function getCurrentEmail() {
  const session = await getSession();
  return session ? session.getIdToken().payload.email : null;
}

// For pages that need a login: sends visitors who aren't logged in to the
// login page, which brings them back here afterwards. Returns the session.
export async function requireLogin() {
  const session = await getSession();
  if (!session) {
    const page = location.pathname.split("/").pop() || "index.html";
    location.replace(`login.html?next=${encodeURIComponent(page)}`);
    return new Promise(() => {}); // never resolves; the page is navigating away
  }
  return session;
}

// Returns the page to open after logging in: the "next" query parameter if it
// is on the allowed list, otherwise the dashboard.
export function nextPageAfterLogin() {
  const next = new URLSearchParams(location.search).get("next");
  return SAFE_NEXT_PAGES.has(next) ? next : "dashboard.html";
}

// Turns a Cognito error into a message for the user.
export function friendlyError(err) {
  switch (err?.code || err?.name) {
    case "UsernameExistsException":
      return "An account with this email already exists. Log in instead, or confirm it if you haven't yet.";
    case "InvalidPasswordException":
      return "Password must be at least 8 characters and include an upper case letter, a lower case letter and a number.";
    case "InvalidParameterException":
      return "Please check the email address and password.";
    case "CodeMismatchException":
      return "That code is incorrect. Check the email and try again.";
    case "ExpiredCodeException":
      return "That code has expired. Use Resend code to get a new one.";
    case "UserNotConfirmedException":
      return "This account isn't confirmed yet. Enter the code from your email.";
    case "NotAuthorizedException":
    case "UserNotFoundException":
      return "Incorrect email or password.";
    case "LimitExceededException":
    case "TooManyRequestsException":
    case "TooManyFailedAttemptsException":
      return "Too many attempts. Wait a few minutes and try again.";
    case "NetworkError":
      return "Can't reach the login service. Check your internet connection.";
    default:
      return err?.message || "Something went wrong. Please try again.";
  }
}
