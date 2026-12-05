/**
 * Storefront request form.
 *
 * Posts to the app through the Shopify App Proxy (same origin as the shop, so
 * no CORS and no third-party script). The response is only ever a confirmation
 * — the app deliberately returns no matches, products, prices, or stock to the
 * storefront. Do not add code here that expects any.
 *
 * Bot defence handled here:
 *   - a single-use token fetched from the app on FIRST INTERACTION, so the
 *     server can tell how long the form was actually being filled in
 *   - a honeypot field rendered off-screen in the Liquid block
 * The real limits (per IP, per email, global daily cap) live server-side.
 */
(function () {
  "use strict";

  var MESSAGES = {
    generic:
      "Something went wrong. Please try again, or call the store and we'll help you.",
    offline: "We couldn't reach the store. Please check your connection and try again.",
    photo:
      "We couldn't read that photo. Try a screenshot or a JPEG, or send the form without a photo.",
  };

  // The photo is shrunk in the browser before it is sent: a phone photo can be
  // 5-10 MB, which is slow on a mobile connection and more than staff need to
  // see. Redrawing it on a canvas also drops its location data (EXIF).
  var PHOTO_MAX_SIDE = 1280;
  var PHOTO_MAX_CHARS = 1800000; // ~1.3 MB once decoded; the server allows 2 MB

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        resolve({ img: img, url: url });
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("unreadable"));
      };
      img.src = url;
    });
  }

  function shrinkPhoto(file) {
    return loadImage(file).then(function (loaded) {
      var img = loaded.img;
      var scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      var w = Math.max(1, Math.round(img.naturalWidth * scale));
      var h = Math.max(1, Math.round(img.naturalHeight * scale));
      var canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      var ctx = canvas.getContext("2d");
      // JPEG has no transparency: paint white first so a PNG screenshot with a
      // transparent background doesn't turn black.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(loaded.url);
      var quality = 0.82;
      var data = canvas.toDataURL("image/jpeg", quality);
      while (data.length > PHOTO_MAX_CHARS && quality > 0.4) {
        quality -= 0.15;
        data = canvas.toDataURL("image/jpeg", quality);
      }
      if (data.indexOf("data:image/jpeg") !== 0 || data.length > PHOTO_MAX_CHARS) {
        throw new Error("unreadable");
      }
      return data;
    });
  }

  function init(root) {
    if (root.dataset.wbjReady === "true") return;
    root.dataset.wbjReady = "true";

    var form = root.querySelector("[data-wbj-form]");
    var success = root.querySelector("[data-wbj-success]");
    var errorBox = root.querySelector("[data-wbj-form-error]");
    var button = root.querySelector("[data-wbj-submit]");
    if (!form || !success || !button) return;

    var path = root.dataset.proxyPath || "/apps/requests";
    var buttonLabel = button.textContent;
    var tokenPromise = null;
    var submitting = false;

    // ---- Optional photo ----
    var photoInput = root.querySelector("[data-wbj-photo]");
    var photoPreview = root.querySelector("[data-wbj-photo-preview]");
    var photoImg = root.querySelector("[data-wbj-photo-img]");
    var photoRemove = root.querySelector("[data-wbj-photo-remove]");
    var photoData = null;
    var photoPending = null;

    function clearPhoto() {
      photoData = null;
      photoPending = null;
      if (photoInput) photoInput.value = "";
      if (photoPreview) photoPreview.hidden = true;
      if (photoImg) photoImg.removeAttribute("src");
    }

    if (photoInput) {
      photoInput.addEventListener("change", function () {
        var file = photoInput.files && photoInput.files[0];
        clearError();
        photoData = null;
        if (!file) {
          clearPhoto();
          return;
        }
        var thisPick = shrinkPhoto(file)
          .then(function (data) {
            if (photoPending !== thisPick) return; // a newer pick replaced it
            photoData = data;
            if (photoImg) photoImg.src = data;
            if (photoPreview) photoPreview.hidden = false;
          })
          .catch(function () {
            if (photoPending !== thisPick) return;
            clearPhoto();
            showError(MESSAGES.photo);
          });
        photoPending = thisPick;
      });
    }
    if (photoRemove) {
      photoRemove.addEventListener("click", function () {
        clearPhoto();
        if (photoInput) photoInput.focus();
      });
    }

    // Fetch a token the moment the shopper starts filling the form, not on page
    // load: the server requires a few seconds between issuing the token and
    // receiving the submission, and that should measure real fill time.
    function primeToken(force) {
      if (tokenPromise && !force) return tokenPromise;
      tokenPromise = fetch(path, {
        method: "GET",
        headers: { Accept: "application/json" },
      })
        .then(function (res) {
          if (!res.ok) throw new Error("token request failed: " + res.status);
          return res.json();
        })
        .then(function (data) {
          return data && data.token;
        })
        .catch(function () {
          tokenPromise = null; // let the submit handler try again
          return null;
        });
      return tokenPromise;
    }

    form.addEventListener("focusin", function () { primeToken(false); }, { once: true });
    form.addEventListener("input", function () { primeToken(false); }, { once: true });

    // Never block a real customer because the token endpoint hiccuped. Retry
    // once at submit time; if it still fails, submit WITHOUT a token — the
    // server accepts that in degraded mode and falls back to validation and
    // rate limits. Silently refusing every shopper would be far worse than the
    // small amount of bot cover this layer provides.
    function ensureToken() {
      return primeToken(false).then(function (token) {
        return token || primeToken(true);
      });
    }

    function showError(message) {
      if (!errorBox) return;
      errorBox.textContent = message;
      errorBox.hidden = false;
    }

    function clearError() {
      if (!errorBox) return;
      errorBox.hidden = true;
      errorBox.textContent = "";
    }

    function setBusy(busy) {
      submitting = busy;
      button.disabled = busy;
      button.textContent = busy ? "Sending…" : buttonLabel;
    }

    function value(name) {
      var el = form.elements[name];
      return el ? String(el.value || "").trim() : "";
    }

    function payload(token) {
      return {
        token: token || "",
        name: value("name"),
        email: value("email"),
        phone: value("phone"),
        description: value("description"),
        budget: value("budget"),
        wbj_x2: value("wbj_x2"),
        photo: photoData || "",
      };
    }

    // Belt and braces against the autofill failure that silently dropped real
    // submissions: if anything managed to populate the honeypot in a browser
    // that IS running this script, it was autofill or a password manager, not a
    // bot. Clear it. A bot that POSTs without running our JS never gets here, so
    // the honeypot still does its job against the traffic it's meant to catch.
    function clearHoneypot() {
      var hp = form.querySelector("[data-wbj-hp]");
      if (hp && hp.value) {
        hp.value = "";
      }
    }

    function post(token) {
      return fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload(token)),
      }).then(function (res) {
        return res
          .json()
          .catch(function () { return {}; })
          .then(function (data) { return { status: res.status, data: data }; });
      });
    }

    function succeed() {
      form.hidden = true;
      success.hidden = false;
      // Move focus so screen-reader users land on the confirmation.
      success.focus();
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (submitting) return;

      // Let the browser surface its own messages for empty/!valid fields first.
      if (!form.checkValidity()) {
        form.reportValidity();
        return;
      }

      clearError();
      clearHoneypot();
      setBusy(true);

      // A photo still being shrunk must finish first, or it is silently lost.
      Promise.resolve(photoPending)
        .catch(function () {})
        .then(ensureToken)
        .then(post)
        .then(function (result) {
          // A stale token is the one error worth retrying silently — the
          // shopper left the tab open, which is not their fault.
          if (!result.data.ok && result.data.retryable) {
            return primeToken(true).then(post);
          }
          return result;
        })
        .then(function (result) {
          if (result.data && result.data.ok) {
            succeed();
            return;
          }
          showError((result.data && result.data.error) || MESSAGES.generic);
          setBusy(false);
        })
        .catch(function () {
          showError(MESSAGES.offline);
          setBusy(false);
        });
    });
  }

  function initAll() {
    document.querySelectorAll("[data-wbj-request-form]").forEach(init);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAll);
  } else {
    initAll();
  }

  // Theme editor re-renders blocks without a page load.
  document.addEventListener("shopify:section:load", initAll);
  document.addEventListener("shopify:block:select", initAll);
})();
