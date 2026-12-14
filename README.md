# ReLoop — replacement project files

This folder is a complete local ReLoop app: browser interface, Express API, PostgreSQL schema and repeatable migrations. The package intentionally does not include a real `.env` file.

## Keep your existing settings

When copying these files into `D:\chatgpt final`, leave the existing `.env` file in place. The ZIP does not contain `.env`, so extracting it over the project will not replace that file. Keep the existing `node_modules` folder too.

## Start it

1. Open PowerShell in `D:\chatgpt final`.
2. Run `npm start`.
3. Wait for `ReLoop API listening on 3000`.
4. Open `http://localhost:3000` in your browser.

On startup, the server creates/updates the app tables and applies the migrations automatically. You do not need to paste SQL into pgAdmin. The database account in `.env` still needs to be able to connect to PostgreSQL and create/update tables. If the server reports a PostgreSQL password or connection error, it cannot initialize until that existing connection works; this project does not edit `.env`.

## Separate workspaces

The home page now opens each workspace separately. The same sign-in pages also have direct addresses for bookmarks:

- Customer: `http://localhost:3000/customer`
- Collection Centre: `http://localhost:3000/collection-centre`
- Driver: `http://localhost:3000/driver`
- Company: `http://localhost:3000/company`

Sign-in checks the account role. If an email belongs to a different role, the page explains which workspace to open. Customer and company accounts can register; centre and driver accounts are provisioned for their team.

## Pickup workflow

1. A customer submits a return with an address and map pin. The locality links it to the service centre, or holds it in the unassigned queue if no centre is mapped.
2. In the Collection Centre portal, open **Requests by locality**, review new returns and verify them.
3. Select **Review returns** for that locality, choose the verified stops, select that centre’s available driver and vehicle, then choose **Assign selected returns**.
4. The route appears in that driver’s portal and the driver gets an on-screen assignment alert. The driver accepts it, starts the journey with device GPS enabled, follows the directions and confirms each pickup.
5. While the customer route is live, verified unassigned requests from the same centre within 1.5 km of the driver’s latest GPS position appear in **Pickup nearby**. The driver can add the stop if the vehicle has capacity or skip it. The centre receives a route update when a stop is added.
6. When the driver reaches the centre, the centre confirms receipt. It can then assign a company destination for the second journey. The company map follows the driver while that trip is live.

Each demo centre has its own demo manager, driver and vehicle. The centre’s **Driver and vehicle status** panel shows the exact driver email and whether its vehicle is available, assigned or on route. Demo accounts are for local development only; the startup log prints their shared demo password.

## Pune locations and demo access

At startup, the app creates eight local demo centres and maps one demo centre to each of these areas: Katraj, Kondhwa, Bibwewadi, Dhankawadi, Warje, Aundh/Baner, Yerawada/Viman Nagar, and Hadapsar. Their map pins are approximate area points near addresses listed in Pune civic-service directories. They are clearly labelled `DEMO` in the app and database.

Those public Pune pages list ward, kiosk, or property-tax service addresses; they do **not** verify plastic acceptance by ReLoop. The points prove the app’s locality assignment and map workflow only. The app must not be used to direct real pickups to those buildings without confirming the location, permission, and waste-acceptance service first. The publicly listed EcoKaari address is a real plastic donation/drop-off reference, but EcoKaari says it has no collection-centre or pickup service; it is not used as one of the ReLoop demo centres.

For local development, `npm start` also creates demo manager and driver accounts linked to the eight demo centres, plus one demo company account with a demo destination pin. The terminal prints their login emails and one shared demo password. Choose **Collection Centre**, **Driver**, or **Company** on the sign-in screen and use the matching email. These development-only accounts and map points are demonstrations, not real staff or facilities; they are not created when `NODE_ENV=production`.

Customer and public company signup still require email OTP. A public company signup creates and links its company profile automatically; after OTP verification, set its destination address and pin in the Company workspace. For a local end-to-end demo, use the preconfigured demo company instead. Collection-centre managers create customer-to-centre batches first, confirm centre receipt, then choose the demo or registered company for the separate company journey. Each centre has an available demo driver and vehicle to exercise both trips.

## Location, directions and live tracking

- Customer pickup: allow location access for `localhost`, click **Use my current location**, and adjust the draggable map pin if needed. The app retries GPS using the browser's lower-power location provider if its first lookup fails. A map click is the fallback if the browser or Windows cannot provide location; exact device GPS still depends on browser permission and Windows Location Services.
- First journey: the centre verifies returns, chooses a driver and creates a customer-pickup batch. The driver workspace provides Google Maps directions from the device’s current position to each customer pin and a WhatsApp share link. After the driver records pickup and arrives, the centre manager confirms receipt.
- Second journey: after centre receipt, the manager chooses a company that has saved its receiving address and pin. The same assigned driver takes the batch from the centre to the company. The company sees the centre, destination and live driver position through Socket.IO while that journey is active.
- The driver must acknowledge and start each assigned journey. The app waits for a real device GPS fix, then saves that first position in the same database transaction that starts the journey. If that save fails, the journey remains unstarted instead of appearing live without a location. It then shares updates while the journey is active and resumes the location watch after the driver reopens the workspace.
- If the driver map does not show the live pin, read the red message under the Driver Assignments heading. Allow Location for `localhost` in the browser’s site settings and turn on Windows Location Services. Keep the driver workspace open during a trip; a refresh restarts the location watch for any active journey.
- Maps use Leaflet with OpenStreetMap tiles and OSRM road routes. The route has a white outline, bright red path and animated yellow travel dashes; the live driver marker pulses. Map zoom is fitted once so live updates do not keep jumping the view, and resizing a hidden dashboard refreshes the map size.
- The free public OSRM demo route server allows reasonable non-commercial use, requests no faster than one per second, and provides no uptime/latency guarantee. If it is unavailable, the map draws a visibly dashed straight-line preview and keeps Google Maps directions available. Do not use the public demo endpoint for high-volume or commercial dispatch; host OSRM or choose an appropriate provider then.
- OpenStreetMap tiles also need an internet connection. Browser GPS normally requires `localhost` or HTTPS, browser Location permission, and Windows Location Services to be enabled.

## Email OTP

The actual `.env` controls email delivery. Keep its current values as requested. Customer/company signup needs a working SMTP host, account, app password, and sender address. The OTP lasts ten minutes, permits five attempts, and can be resent after a one-minute wait. If the SMTP provider rejects login, the app will show the provider error; code changes cannot repair an invalid SMTP password without changing the mail-account settings.

## Data notes

- Weights are stored in grams. Older return rows are migrated where their legacy fields allow it.
- Tracking codes are customer-name slugs plus four digits; UUIDs remain internal database IDs.
- If a user changes their city or the real sites are confirmed, replace the demo records with authorized addresses and coordinates before using dispatch.

## Research references for the demo map

- [Pune Municipal Corporation Property Tax — ward, kiosk and service-centre addresses](https://propertytax.punecorporation.org/CollectionCenter.html). The page describes civic/property-tax locations, not ReLoop plastic collection.
- [Pune Municipal Corporation circular — official ward-office website links](https://adc-ecos.enlightcloud.com/1133pmcwebsitev2/s3fs-public/circular/Website%20Circular%2024-11-2023.pdf?VersionId=502813fd-7171-4c68-a9d3-45a8673e309f#page=4).
- [EcoKaari — Pune plastic donation/drop-off address and service limits](https://ecokaari.org/pages/donate-plastic-to-ecokaari).

