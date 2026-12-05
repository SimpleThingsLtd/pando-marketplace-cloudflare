// Open the ordinary listing or offer review from an existing OpenSea order.
export function mountOrderForms(suggestPrice) {
  for (const details of document.querySelectorAll("[data-mirror]")) {
    details.addEventListener("toggle", async () => {
      if (!details.open || details.dataset.started) return;
      details.dataset.started = "1";
      const { base, name, owner, token, net } = details.dataset;
      const host = details.querySelector("section");
      const status = details.querySelector("[data-mirror-status]");
      const suggestion = net && suggestPrice ? await suggestPrice(base, net, token, status) : null;
      const version = new URL(import.meta.url).search;
      const { formatEth, mountListing } = await import(`./listing.js${version}`);
      let flow;
      if (token !== undefined) {
        Object.assign(host.dataset, { listBase: base, listToken: token, listOwner: owner });
        flow = mountListing(host);
      } else {
        const { mountOffer } = await import(`./hub-offers.js${version}`);
        Object.assign(host.dataset, { offerBase: base, offerName: name, mirrorOwner: owner });
        flow = mountOffer(host);
      }
      status.textContent = suggestion
        ? `OpenSea seller proceeds: ${formatEth(net)} ${token === undefined ? "WETH" : "ETH equivalent"}. You can edit the suggested price.`
        : "Enter the price you want to sign.";
      if (suggestion && flow) {
        flow.setInput(formatEth(suggestion), flow.days);
        flow.changed();
      }
    });
  }
}
