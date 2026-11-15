// A module script: its src is rewritten to a snapshot URL, and the
// root-absolute import below goes through the injected import map, so it
// loads from the same commit as the page.
import { formatPrice } from "/deck/format.js";

const seqElement = document.getElementById("seq");
seqElement.textContent = window.follia?.seq ?? "(not served by Follia)";

const list = document.getElementById("prices");
const response = await window.follia.fetch("/data/prices.json");
const prices = await response.json();
list.replaceChildren(
  ...Object.entries(prices)
    .filter(([, value]) => typeof value === "number")
    .map(([name, value]) => {
      const item = document.createElement("li");
      item.textContent = `${name}: ${formatPrice(value)}`;
      return item;
    }),
);
