"use strict";

const form = document.querySelector("#login-form");
const username = document.querySelector("#username");
const password = document.querySelector("#password");
const message = document.querySelector("#login-message");
const submit = document.querySelector("#login-button");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  message.textContent = "";
  username.removeAttribute("aria-invalid");
  password.removeAttribute("aria-invalid");

  if (!username.value.trim() || !password.value) {
    const firstInvalid = username.value.trim() ? password : username;
    firstInvalid.setAttribute("aria-invalid", "true");
    message.textContent = "Enter your username and password.";
    firstInvalid.focus();
    return;
  }

  submit.disabled = true;
  submit.setAttribute("aria-busy", "true");
  submit.textContent = "Signing in";
  try {
    const response = await fetch("/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: username.value.trim(),
        password: password.value,
      }),
    });
    const result = await response.json();
    if (!response.ok) {
      message.textContent = result.detail || "Sign-in failed. Try again.";
      password.setAttribute("aria-invalid", "true");
      password.focus();
      return;
    }
    window.location.replace("/");
  } catch {
    message.textContent = "The server could not be reached. Check your connection and retry.";
  } finally {
    submit.disabled = false;
    submit.removeAttribute("aria-busy");
    submit.textContent = "Sign in";
  }
});
