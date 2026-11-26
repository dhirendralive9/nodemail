// lib/sanitizeHtml.js — strip active content from email HTML while keeping layout.
//
// Email bodies come from untrusted senders. They are already rendered inside a
// script-less sandboxed iframe; this is the second layer: no <script>, no event
// handlers, no javascript: URLs, no forms/iframes/objects, links open safely.

const sanitizeHtml = require("sanitize-html");

const EXTRA_TAGS = [
  "img", "style", "center", "font", "big", "strike", "del", "ins",
];

const COMMON_ATTRS = [
  "style", "class", "align", "valign", "width", "height", "bgcolor", "background",
  "border", "cellpadding", "cellspacing", "color", "dir", "lang", "title",
  "colspan", "rowspan", "face", "size", "role", "nowrap", "span",
];

const OPTIONS = {
  allowedTags: sanitizeHtml.defaults.allowedTags.concat(EXTRA_TAGS),
  allowedAttributes: {
    "*": COMMON_ATTRS,
    a: ["href", "name", "target", "rel"],
    img: ["src", "alt", "width", "height", "border"],
  },
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowedSchemesByTag: { img: ["http", "https", "data", "cid"] },
  allowedSchemesAppliedToAttributes: ["href", "src", "cite", "background"],
  allowProtocolRelative: true,
  // <style> blocks are needed for most HTML email layouts; scripts are not.
  allowVulnerableTags: true,
  nonTextTags: ["script", "textarea", "option", "noscript", "title"],
  transformTags: {
    a: (tagName, attribs) => ({
      tagName: "a",
      attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer nofollow" },
    }),
  },
};

function sanitizeEmailHtml(html) {
  if (!html || typeof html !== "string") return "";
  return sanitizeHtml(html, OPTIONS);
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

module.exports = { sanitizeEmailHtml, escapeHtml };
