# Cine World – backend + MongoDB Atlas

## 1. Create the database (MongoDB Atlas, free)
1. Sign up at https://www.mongodb.com/cloud/atlas and create a free **M0** cluster.
2. **Database Access** → Add a database user (username + password).
3. **Network Access** → Add IP Address → "Allow access from anywhere" (0.0.0.0/0) for testing.
4. **Connect → Drivers** → copy the connection string.

## 2. Configure
```
cp .env.example .env
```
Edit `.env`: paste the connection string into `MONGODB_URI` (replace `<username>` / `<password>`, keep `/cineworld` before the `?`) and set a long random `JWT_SECRET`.

## 3. Add your videos
Put these in the `public/` folder next to `index.html`:
- `varanasi-screen1.mp4`
- `ramayan trailer kk.mp4`
- `jumanji-trailer.mp4`

(All must be H.264 MP4.)

## 4. Run
```
npm install
npm start
```
Open **http://localhost:3000** (not the HTML file directly). Because the server also serves the videos, the file:// video problem goes away – no separate `http.server` needed.

## What is stored in MongoDB
| Collection  | Purpose |
|-------------|---------|
| `users`     | name, email, mobile, bcrypt password hash |
| `bookings`  | ticket ref, movie, theatre, time, seats, snacks, total, user |
| `seatlocks` | one row per booked seat per show per day (unique index = no double booking) |

## API
- `POST /api/auth/signup`, `POST /api/auth/login`, `GET /api/auth/me`
- `GET /api/shows/:key/booked` – seats already taken for a show today
- `POST /api/bookings` (login required) – books seats; returns 409 if any were just taken
- `GET /api/bookings/mine` (login required) – "My tickets"

## Notes
- Some seats still look sold in the 3D hall: that is the original demo "occupancy". Seats booked by real users are added on top of it.
- Seat bookings reset each day (the "Today" showtimes).
- Payment is not real; the booking is saved when you press pay.
- To deploy (Render, Railway, etc.), set the same two environment variables there and use `npm start`. In Atlas, allow the host's IP.
