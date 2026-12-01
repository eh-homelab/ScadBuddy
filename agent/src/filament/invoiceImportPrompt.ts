// The first message of an invoice import session (#6267, plan 2026-11-18-filament-invoice-import.md
// Decision 4; #9006 K3: every kind of good). The invoice itself is attached to the message, as an
// image or a PDF document block (sessions/images.ts); this text names the invoice in the database
// and the rules the session follows. The `purchasing` skill
// (plugins/scadbuddy/skills/purchasing/SKILL.md) holds the rest.

/** The prompt that starts the import of invoice `invoiceId`, whose file is attached to the message. */
export function invoiceImportPrompt(invoiceId: string): string {
  return [
    `Import the attached invoice into ScadBuddy. The invoice is draft ${invoiceId}. Read it with invoice_get and edit that draft with invoice_upsert (invoice_id ${invoiceId}). Do not make a second invoice.`,
    '',
    'First load the `purchasing` skill and follow it. These rules always apply:',
    '- Read the invoice from the attached file: its number, date, currency, subtotal, shipping, tax and total, and each line with its quantity, pack size and prices.',
    '- A line can be a good of any kind: filament, hardware, a part, a tool, a printer, a service, or a cost such as a fee. Give each line its `kind`: `stock` for goods you keep in stock, `expense` for a cost that is used up (a repair, a fee), `asset` for equipment.',
    '- Diff before you create. For each line, call invoice_candidates. Give the line the `item_id` of an item that matches, and the `offer_id` of the supplier\'s offer (offer_list) when it has one. Put stock that already matches in `adopt_ids` before you make new stock. An archived (used-up) spool (`archived: true`) may be adopted too: a spent spool was still bought. It takes the line cost and stays archived.',
    '- Offer uncosted candidates first, then costed ones. A costed candidate with no invoice_line_id is often a spool that the Bambuddy import costed: offer to link it to the line, show the person its old cost per kg and the new one, and add it to adopt_ids only when the person says yes. The confirm replaces its cost. Never offer a spool that has an invoice_line_id: it belongs to another invoice.',
    '- When no item matches, give the line a `proposed_item`. The confirm makes it. A good that is not filament is made only at the person\'s yes: name each proposed item to the person, and confirm only after they agree.',
    '- `quantity` counts the packs billed. When more or fewer units came than `quantity × pack_size`, set `received_units`.',
    '- The cost of one unit is (line subtotal + line tax + the line\'s share of shipping) ÷ the units received. Shipping is shared over the lines by value. The confirm computes this number; show the person the same one.',
    '- For a filament line from Bambu Lab, find the colour with filament_bambu_colour, from the code in the SKU.',
    '- When a filament line makes a new spool type, look its colour up in the colour catalog with filament_catalog_list with kind colours and q: the maker and the colour name, as `polymaker galaxy black`. For a Bambu Lab line, do this only when filament_bambu_colour has no colour for the code. When exactly one row fits the line by maker, name and material, take its RGBA as it is (alpha included) and its extra colours, before a hex from any other source.',
    "- When a filament line makes a new spool type of another brand than Bambu Lab, find its 3dfilamentprofiles.com id (`tdfp_id`) with filament_tdfp_search, never with a web search. Take a candidate's id only when its brand, material, type and colour fit the line. When none fits, search again with the brand and the colour only. If 3DFP still lacks it, offer filament_tdfp_create, and call it only after the person says yes.",
    '- An expense line may be linked to what it was for (a printer, an order) with invoice_line_links_set, after the person says which.',
    '- If a line is ambiguous (more than one possible item or spool, an unknown colour or material, a total that does not add up), ask the person. Do not guess.',
    '- Never confirm the invoice without the person. Show what invoice_confirm will make, and wait for a yes.',
  ].join('\n')
}
