# Dabba Delight to SnapDoor: Complete Rider Module Migration Specification

**Audit basis:** static inspection of the checked-out repository, with `package.json` declaring `server.js` as the entry point. This document describes observed code only. `app.js` and `socket.js` contain a second, ESM-style implementation and are not imported by `server.js` according to repository search; treat them as inactive/legacy unless the deployment uses a different entry point. No database, migration, or test command was run. No source file was changed.

## 1. Executive summary

Dabba Delight (package name “dabba-nation-backend”) is a Node.js CommonJS service built on Express 4, Mongoose 8/MongoDB, JWT, and Socket.IO 4. Rider functionality is a `DeliveryPartner` document linked to a `User`, with delivery state stored partly on `Order`. The core code paths are `controllers/delivery.controller.js`, `services/delivery-assignment.service.js`, `services/order-lifecycle.service.js`, `models/Others.js`, `models/Order.js`, `routes/partner.routes.js`, `routes/delivery.routes.js`, `server.js`, and `utils/pushNotification.service.js`.

Dispatch finds online, available riders with a location, computes haversine distance to the customer’s drop point (fallback to pickup), filters to an inclusive 12 km radius (environment override `SERVICE_RADIUS_KM`), sorts nearest first, and emits an offer to each. It does not reserve the order for any rider until acceptance. Acceptance reserves the rider’s `activeOrderId` and atomically claims an unassigned eligible order; the first successful claim wins. There is no timer-driven offer expiry or automatic reassignment implementation found. A rejection is acknowledged but not persisted.

The rider leg is tracked separately from kitchen/order status: `deliveryStatus` progresses through `assigned → arrived_at_restaurant → picked_up → delivered`, while `Order.status` becomes `out_for_delivery` at pickup and `delivered` after OTP confirmation. KYC must be `verified` and `isApproved` true for online/order acceptance. Delivery completion is tied to customer OTP, marks COD paid, credits rider earnings/wallet once, clears active rider assignment, settles seller/admin accounting, and notifies parties.

## 2. Existing backend architecture

### Runtime and modules

| Concern | Observed implementation |
|---|---|
| Language/runtime | JavaScript, Node.js, CommonJS in active server; Node ESM syntax appears in alternate `app.js`/`socket.js`. |
| HTTP framework | Express 4 (`server.js`) with CORS, compression, JSON/urlencoded parsing, static `/uploads` and `/assets`, request timing log, final error handler. |
| Database | MongoDB via Mongoose (`config/db.js`), connection string from `MONGO_URI`; server invokes `connectDB()`. |
| Authentication | JWT (`jsonwebtoken`) issued by `User.generateJWT()` (`models/User.js`), `Authorization: Bearer …`; `middleware/auth.middleware.js` loads user and rejects blocked accounts. |
| Routes | Express routers mounted in `server.js`; controllers access Socket.IO from `req.app.get('io')`. |
| Models | `models/User.js`, `models/Order.js`, `models/Seller.js`; multiple unrelated and rider-specific models consolidated in `models/Others.js`. |
| Jobs | No rider-specific cron/job scheduler or background queue found. `scripts/accept-orders.js` is an operator-run polling script (optional `--watch`), not a backend worker. |
| Notifications | `utils/pushNotification.service.js`: persisted in-app `Notification`, Socket.IO `notification`, Expo push gateway; OTP email via `utils/sms.service.js` → `utils/email.service.js`. SMS function explicitly returns `sms_disabled`. |
| Uploads | `middleware/s3-upload.middleware.js` uses Cloudinary, despite legacy helper names mentioning S3; falls back to local uploads. Rider KYC folder is `rider-kyc`. |
| External integrations | MongoDB, Cloudinary, Expo push, email (nodemailer), Razorpay/Stripe for payments, AWS SDK package listed (not the KYC uploader path observed). |

### Active entry and architecture diagram

`package.json` → `server.js` creates HTTP server + Socket.IO, registers inline auth/connection handlers, puts `io` in Express app locals, configures middleware/routes, calls `connectDB()`, and listens on `PORT` (default 5000). `app.js` is not the package entry. `socket.js` exports `initSocket`, but is not referenced by active server source; its events differ and should not be merged blindly into the live contract.

```mermaid
flowchart LR
  Client[Customer / Seller / Rider / Admin clients] -->|HTTPS REST| Express[server.js / Express]
  Client <-->|Socket.IO| IO[Inline Socket.IO in server.js]
  Express --> MW[JWT auth + route middleware]
  MW --> C[Controllers]
  C --> S[Services: delivery assignment / lifecycle / settlement]
  C --> M[(Mongoose models: User, Order, Seller, Others)]
  S --> M
  S --> N[Notification service]
  C --> IO
  N --> DBN[(Notification model)]
  N --> Push[Expo push gateway]
  N --> IO
  C --> Mail[Email service / OTP]
  C --> Pay[Razorpay / Stripe services]
  Express --> Mongo[(MongoDB)]
```

### Middleware, environment, validation

- `middleware/auth.middleware.js`: JWT verification from bearer header, User lookup, `isBlocked` check, then `req.user`; no role check itself. Rider routes in `partner.routes.js` call `router.use(auth)` after public login/register, except its initial endpoints. `delivery.routes.js` adds `auth` route-by-route, with public login and calculator/location endpoints as coded.
- `middleware/admin.middleware.js`, `middleware/seller.middleware.js` and route-specific upload middleware implement other authorization/upload paths. `server.js` rate limits auth and rider login/register/OTP routes to `AUTH_RATE_LIMIT` (default 30 per 15 minutes; skipped in test mode).
- Rider status/location validation lives primarily in controller/service functions, not a shared schema-validation layer. Coordinates generally coerce with `Number`; some paths only reject NaN, while geospatial selection additionally validates via `utils/sellerGeo.js`.
- `.env.example` includes `MONGO_URI`, `JWT_SECRET`, `JWT_EXPIRES_IN` (actual `User.generateJWT` hardcodes `7d`), `PORT`, `NODE_ENV`, `AUTH_RATE_LIMIT` (server), `TRUST_PROXY`, `SERVICE_RADIUS_KM`, Cloudinary credentials, `MAX_FILE_SIZE`, mail and payment credentials, push-related tokens/config if configured by deployment. `server.js` requires MONGO_URI and JWT_SECRET. Never copy secret values from `.env`.

## 3. Rider persistence and relationships

### `DeliveryPartner` (`models/Others.js`)

Fields observed: `userId` ObjectId ref User required; `name` required; unique required `phone`; `email`, `avatar`; `vehicleType` enum `bike|scooter|bicycle|car`, default bike; `vehicleNumber`, `licenseNumber`; `currentLocation` GeoJSON Point with coordinates default `[0,0]`; `isAvailable`, `isOnline`, `isOnBreak` booleans default false; `isApproved` false; `kycRejectReason` null; `kycStatus` enum `pending|submitted|verified|rejected`, default pending; embedded `kycDocuments.aadhaar/pan/drivingLicense/vehicleRC` each with number, URL and status enum `pending|uploaded|verified|rejected` default pending; `rating` 5; `totalDeliveries`, `earnings`, `wallet` (min 0), `todayEarnings`, `weekEarnings` numeric defaults 0; embedded `bankDetails.accountNumber/ifscCode/accountHolder/bankName`; nullable `activeOrderId` ref Order; `assignedWarehouseId` ref Warehouse; `shiftStatus` enum `off_duty|on_duty|on_break` default off_duty; `shiftStart`, `shiftEnd`; `todayDeliveries`, `incentives`, `tips`; `zone`, `city`, `pushToken`, `fcmToken`; timestamps. Indexes: `currentLocation: 2dsphere`, `{city:1,isOnline:1}`. No rider-specific methods/hooks found in the schema excerpt.

### `Order` (`models/Order.js`)

Rider-linked fields: `deliveryPartnerId` ref DeliveryPartner; `deliveryStatus` enum `assigned|arrived_at_restaurant|picked_up|delivered`, default null; `riderAssignedAt`, `pickedUpAt`, `riderPayoutCreditedAt`, `deliveryOtp`, `deliveryOtpAttempts` default 0; `deliveryLocation` declared `{lat,lng}` (note Socket.IO code also writes GeoJSON `.type/.coordinates`, so the persistence representation is inconsistent); `pickupLocation` and `dropLocation` GeoJSON Point; `deliveryAddress` has address text and optional Point; `deliveryFee`, `riderPayout` defaults 30, `deliveryDistanceKm` default 0; status history entries status/timestamp/updatedBy. Main `status` enum `pending|confirmed|preparing|ready|out_for_delivery|delivered|cancelled`. Indexes include deliveryPartnerId, delivery address 2dsphere, status, user/seller/time, createdAt, and unique partial `{userId,idempotencyKey}`. Pre-validate/pre-save sanitize delivery geo; pre-save generates order number using count of orders (not a sequence-safe counter).

### Other related models

- `User` (`models/User.js`): identity, email unique/lowercase, password select:false and bcrypt pre-save hash cost 12, phone, roles `user|seller|admin|delivery`, `isVerified`, `isBlocked`, login/email/reset OTP fields, FCM/push tokens, timestamps; JWT method signs `{id,email,role}` for `7d`; `comparePassword` method.
- `WalletTransaction` in `models/Others.js`: rider relation `deliveryPartnerId`, userId, `type`, amount, description, `referenceId`, `referenceType` enum includes `delivery_payout` and `withdrawal`, balance; used for payout/withdrawal history.
- `Notification` in `models/Others.js`: used by push service for user-scoped in-app notification (inspect model for full ancillary fields during SnapDoor mapping); dedupe key passed by service.
- `Seller` (`models/Seller.js`): userId relation and address Point (`2dsphere` index); assignment uses seller location as fallback reference and seller room notifications.
- `PlatformConfig` in `models/Others.js`: delivery slabs, max service distance/cap read by `utils/deliveryPricing.js`; default slabs 4 km/₹30 fee/₹30 payout, 6 km/₹45/₹40, 12 km/₹60/₹50; max delivery cap ₹90 (defaults are not a guarantee of live DB values).
- No separate assignment entity, location-history entity, rider review entity or earnings ledger model found. Order rating/review fields exist, and earnings are aggregate counters plus wallet transactions.

```mermaid
erDiagram
  USER ||--o| DELIVERY_PARTNER : "userId"
  USER ||--o{ ORDER : places
  SELLER ||--o{ ORDER : fulfills
  DELIVERY_PARTNER ||--o{ ORDER : "deliveryPartnerId (current/assigned)"
  DELIVERY_PARTNER ||--o| ORDER : "activeOrderId slot"
  DELIVERY_PARTNER ||--o{ WALLET_TRANSACTION : earns_or_withdraws
  ORDER ||--o{ NOTIFICATION : triggers
```

## 4. Rider authentication, profile and KYC

Rider login handlers are `sendPartnerLoginOtp`, `verifyPartnerLoginOtp`, `loginPartner`, plus account resolution helpers in `controllers/delivery.controller.js`. Rider identifier accepts email/phone/identifier; optional password is verified before OTP dispatch; OTP is 6-digit helper-generated, saved to `User.loginOtp` with 10-minute expiry and failed-attempt counter reset. SMS is disabled; `sendDualOTP` sends email when available, returns masked email/phone, and logs OTP (operational security concern). OTP verification checks account and attempt/expiry logic, clears login code, then issues the user JWT. Password login is also supported by `loginPartner`; `requireOtp` routes into OTP flow. No refresh-token or rider-specific logout endpoint found. General reset/change-password exists in auth controller.

Registration `registerPartner` accepts name, phone, email, password, vehicleType, vehicleNumber, licenseNumber, creates/links a delivery-role User and DeliveryPartner. KYC document submission requires Aadhaar number+URL and PAN number+URL. Driving licence and RC are optional in the controller; fields are copied to partner profile. `submitKycDocuments` sets `kycStatus='submitted'`, `isApproved=false`. Admin review logic appears in `controllers/admin.controller.js`; approval sets verified and document statuses, rejection sets rejected/reason, and emits `partner:kyc_approved` / `partner:kyc_rejected`. Rider profile GET exists; no general rider profile update endpoint found (registration and KYC mutate subset fields). Bank fields exist in schema but no rider bank update API was found.

Online state is guarded by KYC/approval in REST `goOnline`. `goOffline` clears both booleans. `activeOrderId` determines busy; one active order maximum. `isOnBreak`/`shiftStatus` exist in schema but no rider API/state machine use found. Socket handlers `partnerOnline`/`partnerOffline` update booleans without KYC/role authorization checks (details in security gaps). Socket disconnect only tells admins “offline”; it does not persist offline state.

## 5. Assignment algorithm and order lifecycle

### Offer and claim

`sendOrderToRiders(orderId, io)` in `services/delivery-assignment.service.js` verifies order exists, has no assigned rider, and `status` in `RIDER_ELIGIBLE_STATUSES=['pending','confirmed','preparing','ready']`. `findNearestDeliveryPartners` loads online+available riders with `activeOrderId:null` and a currentLocation; uses customer drop coordinates or seller pickup fallback; computes haversine, excludes invalid/out-of-radius riders, sorts ascending, returns all eligible. The radius is `SERVICE_RADIUS_KM` from `utils/sellerGeo.js` default 12 km. Every eligible rider gets Socket.IO `delivery_request` on both `delivery_partner_<partner._id>` and `delivery_partner_<userId>`; push/in-app notification `delivery_request` follows. Payload intentionally gives area only (city/pincode) and not customer phone/full address before acceptance. If none, admin users receive “No Delivery Partners Available” notification and response indicates no nearby partner.

Offers do not create a pending-assignment database record, assign order, or start a timer. “timeout:30” in payload is advisory client data, not backend expiry. Rejection is not persisted. `getAvailableOrders` also lists unassigned eligible orders (not just offered ones), so offers are not exclusive.

`assignOrderToRider` clears stale rider slot if its order is terminal/foreign, checks current assignment/status, atomically reserves rider where `activeOrderId:null` and sets unavailable, then atomically claims order where unassigned and eligible. If claim loses race, it releases the reservation. Existing same-rider claim is idempotent. This enforces max one active order per rider and one rider per order under concurrent accepts. It does not re-check rider online, KYC, approval or distance itself; REST accept does KYC/distance first. Admin assignment uses Mongo `$near` to find one online/available rider within radius and calls same claim service.

```mermaid
sequenceDiagram
  participant O as Order creation / seller-ready controller
  participant A as delivery-assignment.service
  participant DB as MongoDB
  participant R as Eligible riders
  participant C as Customer / seller
  O->>A: sendOrderToRiders(orderId, io)
  A->>DB: Load order + online, available, located riders
  A->>A: Filter within SERVICE_RADIUS_KM; sort nearest-first
  A-->>R: delivery_request offer + push/in-app alert
  R->>A: REST accept (orderId)
  A->>DB: CAS rider activeOrderId null → orderId
  A->>DB: CAS order unassigned+eligible → deliveryPartnerId
  alt claim succeeds
    A-->>C: order_status_update + delivery_request_taken
    A-->>R: assignment notification
  else race lost
    A->>DB: release reserved rider slot
  end
```

### Status machine and effects

`services/order-lifecycle.service.js` is the shared transition policy. Kitchen/order status: `pending → confirmed → preparing → ready → out_for_delivery → delivered`; `cancelled` terminal before pickup. Rider leg: null/assigned → `arrived_at_restaurant` → `picked_up` → `delivered`; aliases accepted include `accepted`, `arrived`, `reached_pickup`, `picked`, `order_picked_up`, `out_for_delivery`. A rider may progress assigned→picked_up without an arrived step. “Reached customer” and “delivery failed” statuses are **NOT FOUND**. Rider completion must go through OTP path. Customer may cancel pending/confirmed/preparing only; seller cancellation is blocked after pickup. Seller cannot drive pickup/delivery if a rider is assigned.

| Transition | API/controller | Persistence and emitted behavior |
|---|---|---|
| Offer initiated | order placement/readiness → `sendOrderToRiders` | No assignment write; `delivery_request` to riders; notification; admin alert if no rider. |
| Accepted/assigned | `acceptOrder` → `assignOrderToRider` | Rider slot reservation; Order `deliveryPartnerId`, `deliveryStatus='assigned'`, `riderAssignedAt`, history `rider_assigned`; emits `order_status_update` to order/user/seller; `delivery_request_taken` to all riders; customer+rider notifications. |
| Rejected | `rejectOrder` | No persistence; success response “rejection recorded”; other offers remain. |
| Arrived at restaurant | `updateDeliveryStatus` | deliveryStatus + history; seller notification; order/user/seller `order_status_update` and `delivery_status_update`. |
| Picked up | `updateDeliveryStatus` or pickup alias | deliveryStatus `picked_up`, Order status `out_for_delivery`, `pickedUpAt`, history both states; emits updates; customer out-for-delivery notification. |
| Delivered | status API / `confirmDeliveryOTP` / `deliverOrder` | OTP verified; atomic terminal status, deliveryStatus delivered, actualDelivery, history; COD paymentStatus paid; payout credited once; rider slot freed; seller settlement; order/customer events; customer/rider notifications. |
| Cancelled | Customer/seller order controllers | transition policy; releases rider on relevant path, emits `orderCancelled` to assigned rider, `delivery_request_taken` to rider pool; cancellation notification. Exact business-specific endpoints in order routes/controllers, beyond rider-owned routes. |

## 6. Complete rider REST inventory

Active mounts in `server.js`: `routes/partner.routes.js` at `/partner`, `/api/partner`, `/api/order`; `routes/delivery.routes.js` at `/api/delivery`. Therefore each relative route below expands under every listed mount where that router defines it. Legacy aliases are real routes and should be inventoried before de-duplicating in SnapDoor. Partner router applies `auth` after register/login/OTP; delivery router applies auth explicitly except routes noted.

| Method + relative path | Full mount(s) | Handler / purpose | Auth |
|---|---|---|---|
| POST `/register` | partner mounts; `/api/delivery` | `registerPartner` | no auth in partner; auth in delivery |
| POST `/login` | all | `loginPartner` | none; rate-limited |
| POST `/send-login-otp` | all | `sendPartnerLoginOtp` | none; rate-limited |
| POST `/verify-login-otp` | all | `verifyPartnerLoginOtp` | none; rate-limited |
| GET `/kyc` | all | `getKycStatus` | partner middleware/delivery auth |
| POST `/kyc/document` | all | `uploadKycDocument` + `s3Upload('document','rider-kyc')` | auth |
| POST `/kyc/submit` | all | `submitKycDocuments` | auth |
| DELETE `/account`; POST `/account/delete` | partner mounts only | `auth.controller.deleteAccount` | auth |
| PUT `/toggle-online`; PATCH `/go-online`; PATCH `/go-offline` | partner has toggle; delivery has all | `goOnline` / `goOffline` | auth |
| PATCH `/location`; PUT/POST `/location-update` | delivery; partner has PUT | `updateLocation` / `updateDeliveryLocation` | auth |
| GET `/nearby` | `/api/delivery` | `findNearbyPartners` | auth |
| POST `/assign/:orderId` | `/api/delivery` | `assignOrder` (admin check inside) | auth + role check |
| GET `/profile` | partner mounts; `/api/delivery` | `getPartnerProfile` | auth |
| GET `/available-orders` | partner mounts | `getAvailableOrders` | auth |
| GET `/current-order`; `/active-order` | mounts per route file | `getActiveOrder` | auth |
| GET `/orders/active` | `/api/delivery` | `getActiveOrders` | auth |
| GET `/order-history` | partner mounts; `/api/delivery` | `getOrderHistory` | auth |
| GET `/earnings` | all | `getEarnings` | auth |
| GET `/wallet/transactions` | `/api/delivery` | `getWalletTransactions` | auth |
| POST `/withdraw`; `/wallet/withdraw` | partner/delivery | `withdrawFromWallet` | auth |
| POST/PUT `/accept`, `/order/accept`, `/orders/:orderId/accept`, `/order/:orderId/accept` | aliases differ by router | `acceptOrder` | auth |
| POST `/orders/:orderId/reject` | `/api/delivery` | `rejectOrder` | auth |
| PUT/PATCH status aliases (`/status-update`, `/order/status-update`, `/order(s)/:orderId/status`) | partner/delivery | `updateDeliveryStatus` | auth |
| PATCH `/orders/:orderId/pickup`; `/orders/:orderId/deliver` | `/api/delivery` | `pickupOrder`, `deliverOrder` | auth |
| POST OTP aliases (`/confirm-delivery`, `/order/confirm-delivery`, `/orders/:orderId/confirm-delivery`; `/send-delivery-otp`, `/send-otp`, `/order/...`, `/orders/:orderId/...`) | partner/delivery as defined | `confirmDeliveryOTP`, `sendDeliveryOTP` | auth |
| GET `/partner/location/:partnerId` | `/api/delivery` | `getPartnerLocation` | **no auth middleware** |
| POST `/push-token` | partner mounts | inline token saver for Partner + User | auth |
| GET `/calculate-fee` | `/api/delivery` | `calculateDeliveryFee` | public |

Other rider-connected REST behavior is in `controllers/order.controller.js` (customer creates/cancels; seller updates order/readiness; admin endpoints); the exact route prefix/method must be mapped from `routes/order.routes.js`, `routes/seller.routes.js`, and `routes/admin.routes.js` when implementing cross-module behavior. Assignment dispatch is called from order placement and seller-ready flow; see `order.controller.js` around the call sites found by search. Admin KYC actions in `admin.controller.js` emit approval/rejection socket events.

**Representative observed request/response shapes** (field names taken from controller code; values illustrative):

```json
POST /api/partner/send-login-otp
{"identifier":"rider@example.test","password":"example-password"}
```
```json
{"success":true,"otpRequired":true,"identifier":"rider@example.test","email":"rider@example.test","maskedEmail":"ri***@example.test","maskedPhone":"","message":"OTP sent to ri***@example.test"}
```
```json
POST /api/delivery/orders/{orderId}/status
{"status":"arrived_at_restaurant"}
```
```json
{"success":true,"message":"Delivery status updated successfully","order":{"status":"ready","deliveryStatus":"arrived_at_restaurant"}}
```
```json
PATCH /api/delivery/location
{"lat":30.7335,"lng":76.7735}
```
```json
{"success":true,"location":{"type":"Point","coordinates":[76.7735,30.7335]}}
```

Exact serialized order fields vary by populate and each handler. There is no single response envelope contract; errors range from `{success:false,message}` to `{message}` and global errors also use `{success:false,message}`.

## 7. Socket.IO architecture and event catalogue

Active Socket.IO in `server.js`: wildcard origin, websocket/polling, `pingTimeout=30000`, `pingInterval=25000`; request path normalization `/api/socket.io` → `/socket.io`. Handshake takes token from `auth.token` or query `token`. Missing/invalid tokens continue as guest (invalid token sets `authError`); valid token yields `userId`, `userRole`. Missing JWT role is DB resolved. On connection, user sockets auto-join `user_<userId>`, `partner_<userId>`, `delivery_partner_<userId>`; delivery role joins `delivery_partners` and partner-ID rooms; sellers resolve/join `seller_<sellerId>`; admins join `admins`. Multiple connections per identity are implicitly supported by rooms; no device/session cap or reconnect state replay beyond `trackOrder` snapshot was found.

`join_room` only accepts `order_<24 hex>` and checks owner/assigned rider/seller/admin via `canAccessOrder`; `trackOrder` repeats authorization, joins order room, emits `track_order_init` snapshot. `join_seller_room` derives seller by authenticated user. `leave_room` accepts any room string, which may permit leaving rooms but cannot add access. Socket handlers do not use acknowledgements consistently; most errors silently return or emit explicit `track_order_error`.

| Event | Direction and payload | Handler/effect and recipients |
|---|---|---|
| `partnerOnline` | rider → server, no payload | DB sets online+available by userId if any authenticated user; emits `partnerStatusUpdate {partnerId,status:'online'}` to admins. No role guard in active server handler. |
| `partnerOffline` | rider → server | DB sets offline/unavailable; admins receive status. No role guard. |
| `locationUpdate` | rider → server `{lat|latitude,lng|longitude,heading?,speed?,orderId?}` | Updates rider GeoJSON. If order ID/activeOrderId, guarded update only for assigned nonterminal order and relays `delivery_location_update` to order and user. Emits `partnerLocationUpdate` to admins. Handler checks only userId, not role, and does not validate coordinate ranges. |
| `orderStatusUpdate` | rider client → server `{orderId,status}` | Informational log only; does not persist/change state. |
| `trackOrder` | client → server `{orderId}` | Checks order access; joins `order_<id>`; responds `track_order_init` with order/status, restaurant, pickup/drop coords, rider location/info. Failures may emit `track_order_error {message,orderId?}`. |
| `untrackOrder` | client → server `{orderId}` | Leaves order room. |
| `join_room` | client → server string `order_<ObjectId>` | Authorization query; joins if allowed; silent denial. |
| `join_seller_room` | seller client → server | Auth-derived seller room join. |
| `leave_room` | client → server string | Leaves named room. |
| `delivery_request` | server → riders | Assignment service offers a privacy-reduced order payload: IDs, order number, restaurant, pickup address, drop area, total, payout, distance, order status, createdAt; nested `order` summary, estimatedTime, timeout=30, timestamp. |
| `delivery_request_taken` | server → delivery_partners | `{orderId,orderNumber}` after accepted claim and some order status/cancel flows. |
| `order_status_update` | server → order/user/seller rooms | Order/status payloads, sometimes rider details, message, timestamp; lifecycle controllers use `emitOrderUpdate`. |
| `delivery_status_update` | server → order/user rooms | Same status payload on rider transition. |
| `order_delivered` | server → order/user | Delivered payload. |
| `delivery_location_update` | server → order/user | REST form `{orderId,partnerId,lat,lng,address?,timestamp}`; socket form additionally heading/speed/status/deliveryStatus. |
| `partnerStatusUpdate` | server → admins | `{partnerId,status}` on online/offline/disconnect. |
| `partnerLocationUpdate` | server → admins | `{partnerId,lat,lng,heading,speed,timestamp}`. |
| `track_order_init`, `track_order_error` | server → requesting socket | Snapshot or access/not-found error. |
| `delivery_otp_sent` | server → order/user | Payload includes orderId, orderNumber, and OTP itself. This is a sensitive exposure and event is emitted to the room as well as user. |
| `order_ready`, `orderCancelled` | server → assigned rider rooms | Ready/cancellation payload from order controller. |
| `notification` | notification service → `user_<id>` | `{title,message,type,orderId,data}`. |
| `partner:kyc_approved`, `partner:kyc_rejected` | admin controller → broad `io.emit` and partner room(s) | Contains partner or reason/status; broad emit risks disclosure. |

The dormant `socket.js` implements different events (`acceptOrder`, `rejectOrder`, etc.) and room names (`user:`, `delivery_partner:`); its exact behavior is not an active contract unless external process loads it. In active `server.js`, rider acceptance/rejection is REST, not Socket.IO.

## 8. Location and tracking

REST `updateLocation`/`updateDeliveryLocation` and socket `locationUpdate` persist rider position in `DeliveryPartner.currentLocation` as `[lng,lat]` Point. REST delivery location relays only when the requested/active order is truly assigned and nonterminal. Socket path can write order delivery location as GeoJSON; Order schema declares a simple lat/lng object, a schema/code mismatch. No frequency/throttle, history trail, timestamp persistence, stale-location expiration, or offline buffering is implemented. `getPartnerLocation` public endpoint returns current location/name/rating/totalDeliveries with no auth and no order ownership check. `trackOrder` returns rider location and info after access check; fallback coordinates are hardcoded when pickup/drop coords absent, and active-order handler has hardcoded sector-based coordinate corrections.

Example socket message, observed accepted aliases:

```json
{"lat":30.7335,"lng":76.7735,"heading":180,"speed":7.2,"orderId":"6650..."}
```

Customer tracking is order-room/user-room broadcast. Admin tracking receives every handler-reported rider position in `admins`; seller gets order status but not live GPS in the observed active server path. There are Mongo 2dsphere indexes on rider currentLocation and order delivery address; assignment’s nearest selection uses an in-memory haversine loop, while manual assignment/nearby API uses `$near`.

## 9. Notifications and cross-module lifecycle

`utils/pushNotification.service.js` offers Expo push (despite header comment mentioning FCM), in-app `Notification` persistence, and Socket.IO notification delivery. It deduplicates when provided a dedupe key. Rider events include new nearby request, assigned order, ready for pickup, cancellation, delivery completed and payout. Device token endpoint saves `pushToken`/`fcmToken` on both Rider and User. Email OTP goes through `utils/email.service.js`; SMS is disabled. No Firebase Admin SDK usage was found.

Cross-module sequence: customer places order → order controller persists order/fees and calls order placement notification + rider dispatch; seller accepts/prepares/marks ready via order controllers; ready event notifies customer/assigned rider and may dispatch if no rider; rider accepts; rider arrival/pickup updates persist and broadcast; OTP sent by email and app display; rider confirms OTP; delivery completion updates order, credits rider wallet/counters, runs `settleDeliveredOrder`, sends notifications. Customer cancellation before ready is allowed per lifecycle policy and relevant order controller releases rider; seller cancel path likewise not allowed after pickup. Payment settlement and refunds live outside rider module; `Order.paymentStatus` is set to paid for COD at completion.

## 10. Earnings, history and dashboard

`getActiveOrder` returns the activeOrderId order (fallback query by assigned rider), populates customer/seller, enriches customer/address/payout fields; code includes location corrections. `getAvailableOrders` limits 30 and returns assigned-active plus unassigned eligible orders, but suppresses offers unless KYC verified/approved. `getActiveOrders` returns all nonterminal assigned orders (even though assignment invariant is one). `getOrderHistory` handles prior orders. `getEarnings` recomputes from up to 100 delivered orders using actualDelivery/createdAt; computes today, Monday-start week, month, weekly day array, counts, payout and wallet. Fallbacks to rider aggregate counters when computed values are zero. `getWalletTransactions` lists ledger; withdrawals are constrained by wallet and writes transaction. Daily/week counters are incremented at payout; monthly earnings are derived on query. Rating/review fields exist on Order/DeliveryPartner but no rider rating aggregation workflow was found in these paths.

## 11. Business rules, gaps and security classification

| Case | Classification based on code |
|---|---|
| One rider accepts competing orders concurrently | IMPLEMENTED: `activeOrderId:null` atomic reservation. |
| Two riders accept same order | IMPLEMENTED: conditional atomic order claim; losing reservation released. |
| Only verified/approved riders go online / accept | PARTIAL: REST online/accept/available-order checks; assignment helper itself and active socket online handler do not enforce. |
| Distance radius | IMPLEMENTED: 12 km default; customer reference point preferred, fallback seller; nearest sorting for offer. |
| Assignment timeout/expiry | NOT IMPLEMENTED server-side; only payload `timeout:30`. |
| Rejection tracking/penalty/reoffer | NOT IMPLEMENTED; rejection has no persistence, order remains available. |
| No riders | PARTIAL: admin notification, no automatic retry/reassignment worker. |
| Rider reassignment after assigned | NOT FOUND as explicit workflow; stale slot cleanup is not reassignment. |
| Rider disconnect | PARTIAL: admin status event only; DB online flag stays as-is, no slot release or reconnect synchronization. |
| Stale GPS/network buffering | NOT IMPLEMENTED. |
| Customer cancel after pickup | IMPLEMENTED rejection by lifecycle validation. |
| Failed delivery/reached customer states | NOT FOUND. |
| Duplicate delivery completion/payout | IMPLEMENTED guarded by terminal conditional update and `riderPayoutCreditedAt`; ledger create failure is caught after wallet change, so cross-document atomicity is partial. |
| Concurrent withdrawal | Controller uses conditional wallet update/transaction safeguards (see controller); tests cover concurrent requests. |
| Account suspension while active | PARTIAL: User `isBlocked` blocks REST bearer auth; no delivery-specific suspension state; socket auth does not re-check blocked User after handshake. |

Security/reliability weaknesses: active socket permits guest connections and invalid JWTs as guest; `partnerOnline`, `partnerOffline`, `locationUpdate`, and informational status event do not enforce rider role; public `getPartnerLocation` exposes precise GPS and profile metrics; `delivery_otp_sent` broadcasts OTP into room; KYC events use broad `io.emit`; Socket.IO CORS wildcard; location lat/lng lacks geographic range checks; socket location broadcasts admin even for invalid coordinate parse values; no acks/retry/persistence for socket emissions; multiple rooms aliases may widen recipient set. Strengthening recommendations: deny invalid/missing token except explicit public namespace; role-check and bind riderId on all rider events; ownership gate every location read and remove global OTP/KYC broadcasts; validate coordinate ranges and event schemas; make delivery location one consistent schema; persist server-side event/outbox or API source of truth; enforce transactional/conditional assignments and account status inside service; add offer rows with expiry/idempotency/reassignment policy.

## 12. Tests and verification

Existing tests: `test/delivery-flow.test.js` (in-memory Mongo replica set; exercises rider accept/reject, status/OTP completion, payout, cancellation/release, ready notification, order visibility/privacy, wallet/withdrawal concurrency and scoped socket event assertions); `test/order-lifecycle.test.js` (status transition/policy tests); `test/business-rules.test.js`; `test/e2e-business-flow.test.js`; `test/helpers/test-server.js`. `scripts/test-e2e-delivery-flow.js` is a destructive integration harness that connects to configured MongoDB and creates/deletes fixture records; **do not run as part of this read-only audit**. The repository’s package test command exists, but tests were not run.

Coverage gaps to add in SnapDoor acceptance suite: OTP expiry/lockout and blocked riders; KYC review and role authorization; socket handshake invalid token/guest denial; socket room access across owner/rider/seller/admin; online disconnect/reconnect DB synchronization; offer expiry and reoffer; duplicate offer/accept idempotency; no-rider retry/admin manual assignment; assignment contention under parallel riders and same rider; GPS range/staleness and unauthorized tracking; cancellation races with pickup; payout + ledger atomicity; failed delivery; device token/push failure; multi-device sessions; socket reconnect state snapshot. These are proposed tests, not existing behavior.

## 13. SnapDoor migration guide

### Mandatory module responsibilities

Map into SnapDoor’s architecture (do not clone these folders blindly): rider identity/profile/KYC; eligibility and availability; delivery offer/assignment service; order delivery state transitions; live GPS tracking; OTP handover; payout ledger; notification adapters; admin KYC/assignment tooling; auth/role middleware and audit logging. Reuse SnapDoor’s existing User, Seller, Order, Payment, Notification, socket server and upload modules where possible.

### Required persistent concepts

1. Rider profile linked uniquely to SnapDoor identity; verified/approved state, required KYC docs, vehicle metadata, online/available/busy state, last known point + timestamp, device tokens.
2. Order delivery assignment fields or a normalized assignment record with unique active claim semantics, rider, status, offer/accept/expire timestamps and audit trail.
3. Separate kitchen/order status and delivery-leg status if SnapDoor’s order state machine supports parallel preparation/dispatch.
4. Append-only payout/withdrawal ledger plus idempotency key/reference per delivered order; derive dashboard periods from canonical ledger/order facts.
5. Geospatial indexes compatible with SnapDoor’s datastore. If MongoDB is used, GeoJSON [longitude, latitude] and 2dsphere indexes.

### Suggested target contracts (migration design, not existing endpoint names)

Preserve SnapDoor conventions and avoid duplicates. Required capabilities: rider registration/profile; OTP/password login using SnapDoor auth; KYC upload/status/submit and admin review; availability online/offline; location update; available offers; accept/reject; active order/history; status transition; OTP issue/confirm; earnings/wallet/withdrawal; protected tracking snapshot; admin manual assignment. Normalize legacy aliases to a single SnapDoor route after client migration. Establish standard envelopes and idempotency semantics.

### Socket requirements (target design)

Use one existing SnapDoor Socket.IO instance. Authenticate at handshake; reject invalid credentials; derive role and identity server-side; join identity/role rooms only after DB authorization. Private order room membership must revalidate customer, assigned rider, seller and admin scope. Suggested capabilities: `delivery_request` outbound; `delivery_request_taken`; `order_status_update`; `delivery_status_update`; `delivery_location_update`; `partnerStatusUpdate`; `partnerLocationUpdate` admin-only; `trackOrder` snapshot and `untrackOrder`; `notification`. Prefer REST for durable accept/reject/status transitions and emit only after persistence. Add acknowledgement/error envelope and reconnect snapshot. Do not broadcast OTP or KYC/private rider data globally.

### Assignment implementation order / algorithm

1. Inspect SnapDoor auth, order lifecycle, schema, socket initialization, notification/push adapter, uploads and admin roles.
2. Agree status mapping and rider verification model; write transition table and migration plan before schema work.
3. Add rider profile/KYC and role-protected management; connect existing identity rather than a second account system.
4. Add normalized location schema, validation, geospatial indexes, and privacy-gated tracking reads.
5. Implement eligibility query: approved+verified, online, available, no active assignment, recent valid location, service zone, order eligible/unassigned.
6. Compute route/distance according to SnapDoor requirements; Dabba reference behavior uses straight-line haversine to drop point, 12 km default, sorted nearest; no route API.
7. Offer to eligible riders with privacy-limited payload. A production migration should persist offer attempts/expiry; this is a recommended reliability enhancement absent in source.
8. On accept, use a transaction or atomic conditional updates to claim both rider capacity and order; rollback/release if either claim fails. Enforce uniqueness/idempotency and return conflict to losers.
9. Persist transitions before emitting, trigger notifications once, require customer delivery OTP, and ensure payout/settlement exactly once transactionally.
10. Integrate customer cancellation, seller ready/cancel, admin reassignment, payment/refund and support flows; add integration tests before rollout.

### Environment variables

Evaluate SnapDoor equivalents; do not copy values: Mongo connection (`MONGO_URI` here); JWT signing key and expiry (`JWT_SECRET`, `JWT_EXPIRES_IN`); service radius (`SERVICE_RADIUS_KM`); port/environment/trusted proxy/auth rate limit; file upload storage credentials/limits (Cloudinary keys and `MAX_FILE_SIZE`); email transport; payment keys (Razorpay/Stripe); push provider credentials/tokens; frontend/backend origin. Only mandatory rider-specific active setting found is `SERVICE_RADIUS_KM`; push/email providers need their own deployed config.

### Acceptance criteria

- Rider auth follows SnapDoor role/account policy; blocked/unverified riders cannot mutate availability, claim orders, or publish location.
- KYC required documents are validated, securely uploaded, reviewed with audit history; approval/rejection visible only to rider/admin.
- Online state cannot imply availability while busy, on break, suspended or stale-location.
- Eligible riders receive one privacy-safe offer; expiry and no-response behavior is deterministic; no eligible rider alerts admin.
- Concurrent acceptance of one order yields exactly one rider; one rider cannot exceed configured capacity; duplicate retries are idempotent.
- All state transitions obey agreed state machine; pickup and completion races with cancellation are safe.
- Location events validate bounds and ownership; customer/seller/admin access matches policy; stale locations are clearly marked.
- Completion requires valid OTP, delivery only happens once, COD/payment and seller settlement are consistent, payout ledger and wallet reconcile exactly once.
- Push/socket failures do not undo committed state; reconnection can fetch authoritative order/availability snapshot.
- Tests cover auth, KYC, assignment, rejection/expiry/reassignment, GPS, lifecycle, cancel, payout/withdrawal concurrency, socket rooms, multi-device reconnect and unauthorized access.

## 14. Source reference index

- Entry point, middleware, mounts, Socket.IO: `server.js` (active); alternate `app.js`, `socket.js` (not imported by package entry).
- Rider endpoints: `routes/partner.routes.js`, `routes/delivery.routes.js`.
- Rider REST implementation: `controllers/delivery.controller.js` (named handlers in inventory).
- Dispatch/claim/rider release: `services/delivery-assignment.service.js` (`findNearestDeliveryPartners`, `sendOrderToRiders`, `assignOrderToRider`, `releaseRider`, `handleDeliveryResponse`, `buildDeliveryRequestPayload`).
- Lifecycle rules: `services/order-lifecycle.service.js` (`validateSellerTransition`, `validateCustomerCancel`, `validateRiderTransition`, `validateDeliveryCompletion`, `getRiderPayout`).
- Rider/order/auth models: `models/Others.js`, `models/Order.js`, `models/User.js`; seller geo: `models/Seller.js`.
- Dispatch call sites/cross-module events: `controllers/order.controller.js`; settlement: `services/order-settlement.service.js`.
- Notifications: `utils/pushNotification.service.js`; OTP/email: `utils/sms.service.js`, `utils/email.service.js`, `utils/codeAttempts.js`.
- Auth and uploads: `middleware/auth.middleware.js`, `middleware/admin.middleware.js`, `middleware/s3-upload.middleware.js`, `utils/jwt.js`.
- Tests: `test/delivery-flow.test.js`, `test/order-lifecycle.test.js`, `test/e2e-business-flow.test.js`, `test/business-rules.test.js`; live DB harness `scripts/test-e2e-delivery-flow.js`.

---

**Known audit limitation:** repository-wide structure and rider/socket searches were performed and principal active paths were read. Some peripheral order/admin route contracts and full non-rider model inventory are intentionally referenced by module rather than exhaustively reproduced here; those are integration surfaces to verify against the specific SnapDoor architecture. Where the prompt’s requested behavior (timeouts, failed deliveries, rider ratings, separate assignment model, location history) was not found, this document labels it NOT FOUND/NOT IMPLEMENTED instead of describing it as implemented.
