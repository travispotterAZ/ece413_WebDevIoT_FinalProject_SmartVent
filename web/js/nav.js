// Shared navigation bar for every SmartVent page.
//
// Each page has an empty <header id="site-nav"> and imports this module, which
// fills it in. Dashboard and Log out appear only when someone is logged in;
// Log in and Register appear only when nobody is.

import { getCurrentEmail, signOut } from "./auth.js";

const header = document.getElementById("site-nav");
const currentPage = location.pathname.split("/").pop() || "index.html";

// Creates a navigation link, marking it if it is the page being viewed.
function link(href, text) {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = text;
  if (href === currentPage) a.setAttribute("aria-current", "page");
  return a;
}

async function renderNav() {
  const email = await getCurrentEmail();

  const brand = document.createElement("a");
  brand.href = "index.html";
  brand.className = "brand";
  brand.textContent = "SmartVent";

  // On phones the links collapse behind this menu button.
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "nav-toggle";
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", "nav-links");
  toggle.textContent = "Menu";

  const links = document.createElement("nav");
  links.id = "nav-links";
  links.className = "nav-links";
  links.append(link("index.html", "Home"));
  if (email) links.append(link("dashboard.html", "Dashboard"));
  links.append(link("references.html", "References"));

  if (email) {
    const who = document.createElement("span");
    who.className = "nav-user";
    who.textContent = email; // textContent, so the address can't inject HTML
    const logout = document.createElement("button");
    logout.type = "button";
    logout.className = "button button-secondary";
    logout.textContent = "Log out";
    logout.addEventListener("click", () => {
      signOut();
      location.href = "index.html";
    });
    links.append(who, logout);
  } else {
    links.append(link("login.html", "Log in"));
    const register = link("register.html", "Register");
    register.classList.add("button");
    links.append(register);
  }

  toggle.addEventListener("click", () => {
    const open = links.classList.toggle("open");
    toggle.setAttribute("aria-expanded", String(open));
  });

  const bar = document.createElement("div");
  bar.className = "nav-bar container";
  bar.append(brand, toggle, links);
  header.replaceChildren(bar);
}

renderNav();
