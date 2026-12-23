require("dotenv").config();

const path = require("path");
const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const cors = require("cors");
const compression = require("compression");
const rateLimit = require("express-rate-limit");
const fs = require("fs");
const multer = require("multer");

const { MONGODB_URI, JWT_SECRET, PORT = 3000 } = process.env;

// Comma-separated emails that should be admins, e.g. ADMIN_EMAILS=you@example.com
// The account must already exist (sign up on the website first), then restart the server.
const ADMIN_EMAILS = String(process.env.ADMIN_EMAILS || "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

if (!MONGODB_URI || !JWT_SECRET) {
  console.error("Missing MONGODB_URI or JWT_SECRET. Check your .env file.");
  process.exit(1);
}

/* ---------- Models ---------- */

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    mobile: {
      type: String,
      required: true,
      unique: true,
      match: /^[6-9]\d{9}$/,
    },
    passwordHash: {
      type: String,
      required: true,
    },
    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
    },
    blocked: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

const User = mongoose.model("User", userSchema);

const bookingSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    ref: {
      type: String,
      required: true,
      unique: true,
    },
    showKey: {
      type: String,
      required: true,
      index: true,
    },
    movie: String,
    theatre: String,
    time: String,
    showDate: String,
    seats: [String],
    snacks: [
      {
        name: String,
        qty: Number,
        price: Number,
      },
    ],
    total: Number,
    status: {
      type: String,
      enum: ["confirmed", "cancelled"],
      default: "confirmed",
    },
  },
  { timestamps: true }
);

const Booking = mongoose.model("Booking", bookingSchema);

// One document per booked seat.
const seatLockSchema = new mongoose.Schema({
  showKey: {
    type: String,
    required: true,
  },
  seat: {
    type: String,
    required: true,
  },
  booking: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Booking",
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
  },
  // Null means permanently booked; a date means temporary hold expiry.
  expiresAt: {
    type: Date,
    default: null,
  },
});

seatLockSchema.index(
  { showKey: 1, seat: 1 },
  { unique: true }
);

const SeatLock = mongoose.model("SeatLock", seatLockSchema);

// Site settings edited from the admin panel (movies, prices, snacks, showtimes).
const settingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    value: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true, minimize: false }
);

const Setting = mongoose.model("Setting", settingSchema);

/* ---------- Site config (prices, snacks, movies, showtimes) ---------- */

const DEFAULT_CONFIG = {
  movies: [
    { t: "Varanasi", l: "Telugu", g: "Adventure · Mythology", r: 9.6, d: "3h 05m", c: "UA", poster: "", trailer: "" },
    { t: "Tufan", l: "Kannada", g: "Gangster · Period", r: 8.8, d: "2h 30m", c: "A", poster: "", trailer: "" },
    { t: "Ramayana", l: "Hindi", g: "Epic · Mythology", r: 7.2, d: "2h 55m", c: "UA", poster: "", trailer: "" },
    { t: "Aakash", l: "Malayalam", g: "Drama · Sci-fi", r: 8.4, d: "2h 20m", c: "U", poster: "", trailer: "" },
    { t: "Jumanji: The Next Level", l: "English", g: "Adventure · Comedy", r: 8.6, d: "2h 15m", c: "UA 13+", poster: "", trailer: "" },
  ],
  // A-C Classic, D-G Prime, H-J Balcony, K-L Royal Recliner
  prices: [160, 240, 320, 550],
  snacks: [
    { e: "🍿", n: "Popcorn (L)", p: 220 },
    { e: "🧀", n: "Nachos", p: 180 },
    { e: "🥤", n: "Cola", p: 120 },
    { e: "🎁", n: "Combo", p: 399 },
  ],
  times: [
    ["10:15 AM", "2:00 PM", "6:15 PM", "10:00 PM"],
    ["11:00 AM", "2:45 PM", "6:30 PM", "9:45 PM"],
    ["10:45 AM", "3:15 PM", "7:30 PM"],
    ["12:00 PM", "4:00 PM", "8:00 PM"],
    ["9:00 AM", "12:30 PM", "4:30 PM", "8:45 PM"],
  ],
};

let CONFIG = JSON.parse(JSON.stringify(DEFAULT_CONFIG));

const TIME_RE = /^(1[0-2]|[1-9]):[0-5]\d (AM|PM)$/;

// Returns { value } with a cleaned copy, or { error } describing the first problem.
function cleanConfig(input) {
  if (!input || typeof input !== "object") return { error: "Invalid settings" };

  const str = (v, max) => String(v ?? "").trim().slice(0, max);

  if (!Array.isArray(input.movies) || input.movies.length !== 5) {
    return { error: "Exactly 5 movies are required" };
  }

  const movies = [];
  for (const m of input.movies) {
    if (!m || typeof m !== "object") return { error: "Invalid movie" };
    const t = str(m.t, 80);
    const r = Number(m.r);
    if (!t) return { error: "Every movie needs a title" };
    if (!Number.isFinite(r) || r < 0 || r > 10) {
      return { error: "Movie rating must be between 0 and 10" };
    }
    const poster = str(m.poster, 1100000);
    const trailer = str(m.trailer, 500);
    const isTrailerUrl = /^(https?:\/\/|\/Cinema\/)[^\s]+$/i.test(trailer);
    if (trailer && !isTrailerUrl) return { error: "Trailer must be a valid YouTube URL or uploaded /Cinema/ video path" };
    const isImageData = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(poster);
    const isImageUrl = /^(https?:\/\/|\/)/i.test(poster);
    if (poster && !isImageData && !isImageUrl) {
      return { error: "Poster must be an uploaded JPG, PNG, WebP image, or a valid image URL" };
    }
    movies.push({
      t,
      l: str(m.l, 40),
      g: str(m.g, 80),
      r,
      d: str(m.d, 20),
      c: str(m.c, 12),
      poster,
      trailer,
    });
  }
  if (!Array.isArray(input.prices) || input.prices.length !== 4) {
    return { error: "Four seat prices are required" };
  }
  const prices = input.prices.map(Number);
  if (!prices.every((p) => Number.isInteger(p) && p > 0 && p <= 100000)) {
    return { error: "Seat prices must be whole numbers above 0" };
  }

  if (!Array.isArray(input.snacks) || input.snacks.length < 1 || input.snacks.length > 12) {
    return { error: "Add between 1 and 12 snacks" };
  }
  const seen = new Set();
  const snacks = [];
  for (const s of input.snacks) {
    const n = str(s && s.n, 40);
    const p = Number(s && s.p);
    if (!n) return { error: "Every snack needs a name" };
    if (seen.has(n)) return { error: `Duplicate snack name: ${n}` };
    if (!Number.isInteger(p) || p <= 0 || p > 100000) {
      return { error: `Invalid price for ${n}` };
    }
    seen.add(n);
    snacks.push({ e: str(s.e, 8) || "🍿", n, p });
  }

  if (!Array.isArray(input.times) || input.times.length !== 5) {
    return { error: "Showtimes are required for all 5 movies" };
  }
  const times = [];
  for (const row of input.times) {
    if (!Array.isArray(row) || row.length < 1 || row.length > 10) {
      return { error: "Each movie needs 1 to 10 showtimes" };
    }
    const clean = row.map((x) => String(x).trim().toUpperCase());
    if (!clean.every((x) => TIME_RE.test(x))) {
      return { error: "Showtimes must look like 7:30 PM" };
    }
    times.push([...new Set(clean)]);
  }

  return { value: { movies, prices, snacks, times } };
}

async function loadConfig() {
  const doc = await Setting.findOne({ key: "site" }).lean();
  if (doc && doc.value) {
    const r = cleanConfig(doc.value);
    if (r.value) CONFIG = r.value;
  }
}

/* ---------- Helpers ---------- */

const sign = (u) =>
  jwt.sign(
    { id: u._id },
    JWT_SECRET,
    { expiresIn: "30d" }
  );

const pub = (u) => ({
  name: u.name,
  email: u.email,
  mobile: u.mobile,
});

const todayIST = () =>
  new Date(Date.now() + 5.5 * 3600e3)
    .toISOString()
    .slice(0, 10);

const validShowDate = (value) => {
  const date = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const start = new Date(`${todayIST()}T00:00:00Z`).getTime();
  const chosen = new Date(`${date}T00:00:00Z`).getTime();
  const days = Math.round((chosen - start) / 86400000);
  return Number.isFinite(chosen) && days >= 0 && days <= 6;
};

const showKeyOf = (raw) => {
  const value = String(raw || "");
  const splitAt = value.lastIndexOf("|");
  const show = splitAt > -1 ? value.slice(0, splitAt) : value;
  const date = splitAt > -1 ? value.slice(splitAt + 1) : todayIST();
  if (!validShowDate(date)) return null;
  return `${show.slice(0, 120)}|${date}`;
};

const SEAT_RE = /^[A-L]\d{1,2}$/;

const SEAT_FEE_RATE = 0.08;

async function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ")
    ? h.slice(7)
    : null;

  if (!token) {
    return res.status(401).json({
      error: "Please log in",
    });
  }

  let id;
  try {
    id = jwt.verify(token, JWT_SECRET).id;
  } catch {
    return res.status(401).json({
      error: "Session expired, please log in again",
    });
  }

  try {
    const u = await User.findById(id, "blocked role").lean();

    if (!u) {
      return res.status(401).json({ error: "Account not found" });
    }

    if (u.blocked) {
      return res.status(403).json({
        error: "Your account has been blocked. Please contact support.",
      });
    }

    req.uid = id;
    req.role = u.role || "user";
    next();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Could not verify your session" });
  }
}

function adminOnly(req, res, next) {
  if (req.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

const ticketOf = (b) => ({
  id: b.ref,
  m: b.movie,
  th: b.theatre,
  tm: b.time,
  s: b.seats.join(", "),
  total: b.total,
});

const adminBookingOf = (b) => ({
  id: b.ref,
  movie: b.movie,
  theatre: b.theatre,
  time: b.time,
  seats: b.seats,
  snacks: b.snacks || [],
  amount: b.total,
  user: b.user && b.user.name ? b.user.name : "(deleted user)",
  email: b.user && b.user.email ? b.user.email : "",
  status: b.status || "confirmed",
  createdAt: b.createdAt,
});

/* ---------- App ---------- */

const app = express();

app.use(compression());
app.use(cors());

app.use(express.json({
  // Admin posters are compressed before being saved. Trailer videos use multipart upload to disk, not MongoDB.
  // Keep this JSON limit for the five optimised posters and site settings.
  limit: "8mb",
}));

app.use(
  "/api/auth",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
  })
);

/* ---------- Public site config ---------- */

app.get("/api/config", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(CONFIG);
});

/* ---------- Movie cast (TMDB) ---------- */
const castCache = new Map();

// Pin titles that have multiple TMDB search results.
// You can override this ID in .env with TMDB_RAMAYANA_MOVIE_ID.
const TMDB_MOVIE_IDS = {
  ramayana: Number(process.env.TMDB_RAMAYANA_MOVIE_ID || 656908),
};

app.get("/api/movies/:index/cast", async (req, res) => {
  const index = Number(req.params.index);
  const movie = CONFIG.movies[index];

  if (!Number.isInteger(index) || !movie) {
    return res.status(404).json({ error: "Movie not found" });
  }

  const apiKey = process.env.TMDB_API_KEY;
  if (!apiKey) {
    return res.status(503).json({
      error: "Cast service is not configured. Add TMDB_API_KEY to the server .env file.",
    });
  }

  const normalizedTitle = String(movie.t || "").trim().toLowerCase();
  const pinnedId = TMDB_MOVIE_IDS[normalizedTitle];
  const cacheKey = `${normalizedTitle}|${movie.l}|${pinnedId || "search"}`;
  const cached = castCache.get(cacheKey);

  if (cached && cached.expires > Date.now()) {
    return res.json(cached.data);
  }

  try {
    const base = "https://api.themoviedb.org/3";
    const headers = {
      accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    };

    let selectedMovie;

    if (pinnedId) {
      const detailRes = await fetch(
        `${base}/movie/${pinnedId}?language=en-US`,
        { headers }
      );

      if (!detailRes.ok) {
        throw new Error(`TMDB pinned movie lookup failed (${detailRes.status})`);
      }

      selectedMovie = await detailRes.json();

      const returnedTitle = String(selectedMovie.title || "")
        .trim()
        .toLowerCase();
      const releaseYear = String(selectedMovie.release_date || "").slice(0, 4);

      if (returnedTitle !== normalizedTitle || releaseYear !== "2026") {
        throw new Error(
          `Pinned TMDB ID ${pinnedId} did not verify as ${movie.t} (2026). Check TMDB_RAMAYANA_MOVIE_ID.`
        );
      }
    } else {
      const searchUrl =
        `${base}/search/movie?query=${encodeURIComponent(movie.t)}` +
        `&language=en-US&page=1`;

      const searchRes = await fetch(searchUrl, { headers });
      if (!searchRes.ok) {
        throw new Error(`TMDB movie search failed (${searchRes.status})`);
      }

      const search = await searchRes.json();
      const results = Array.isArray(search.results) ? search.results : [];

      const exactMatches = results.filter(
        (item) =>
          String(item.title || "").trim().toLowerCase() === normalizedTitle
      );

      selectedMovie =
        exactMatches.find((item) => {
          const configuredYear = String(movie.year || "").trim();
          return configuredYear &&
            String(item.release_date || "").startsWith(configuredYear);
        }) || exactMatches[0];

      if (!selectedMovie) {
        if (normalizedTitle === "varanasi") {
          const knownCast = [
            { name: "Mahesh Babu", character: "Rudhra" },
            { name: "Priyanka Chopra Jonas", character: "Mandakini" },
            { name: "Prithviraj Sukumaran", character: "Kumbha" },
          ];

          const cast = await Promise.all(knownCast.map(async (person) => {
            let profile = "";
            let biography = "";

            try {
              const personUrl = `${base}/search/person?query=${encodeURIComponent(person.name)}&language=en-US&page=1`;
              const personRes = await fetch(personUrl, { headers });

              if (personRes.ok) {
                const personData = await personRes.json();
                const people = Array.isArray(personData.results) ? personData.results : [];
                const match = people.find(p =>
                  String(p.name || "").trim().toLowerCase() === person.name.toLowerCase()
                ) || people[0];

                if (match) {
                  profile = match.profile_path
                    ? `https://image.tmdb.org/t/p/w500${match.profile_path}`
                    : "";

                  const detailRes = await fetch(
                    `${base}/person/${match.id}?language=en-US`,
                    { headers }
                  );

                  if (detailRes.ok) {
                    const detail = await detailRes.json();
                    biography = String(detail.biography || "").trim().slice(0, 420);
                  }
                }
              }
            } catch (_) {}

            return {
              id: person.name,
              name: person.name,
              character: person.character,
              profile,
              biography,
            };
          }));

          const data = { movie: movie.t, cast, source: "verified cast fallback" };
          castCache.set(cacheKey, {
            data,
            expires: Date.now() + 6 * 60 * 60 * 1000,
          });
          return res.json(data);
        }

        return res.json({
          movie: movie.t,
          cast: [],
          warning: "No exact TMDB title match was found. No unrelated movie was selected.",
        });
      }
    }

    const creditsRes = await fetch(
      `${base}/movie/${selectedMovie.id}/credits?language=en-US`,
      { headers }
    );

    if (!creditsRes.ok) {
      throw new Error(`TMDB cast lookup failed (${creditsRes.status})`);
    }

    const credits = await creditsRes.json();
    const top = Array.isArray(credits.cast) ? credits.cast.slice(0, 10) : [];

    const cast = await Promise.all(
      top.map(async (person) => {
        let biography = "";

        try {
          const detailRes = await fetch(
            `${base}/person/${person.id}?language=en-US`,
            { headers }
          );

          if (detailRes.ok) {
            const detail = await detailRes.json();
            biography = String(detail.biography || "").trim().slice(0, 420);
          }
        } catch (_) { }

        return {
          id: person.id,
          name: person.name || "",
          character: person.character || "",
          profile: person.profile_path
            ? `https://image.tmdb.org/t/p/w500${person.profile_path}`
            : "",
          biography,
        };
      })
    );

    const data = {
      movie: movie.t,
      tmdbId: selectedMovie.id,
      cast,
    };

    castCache.set(cacheKey, {
      data,
      expires: Date.now() + 6 * 60 * 60 * 1000,
    });

    res.set("Cache-Control", "public, max-age=3600");
    return res.json(data);
  } catch (error) {
    console.error("TMDB cast lookup:", error.message);
    return res.status(502).json({
      error: "Could not verify or load cast information. Check the TMDB movie ID and server logs.",
    });
  }
});
/* ---------- Signup ---------- */

app.post("/api/auth/signup", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();
    const mobile = String(req.body.mobile || "").trim();
    const pw = String(req.body.password || "");

    const errors = {};

    if (name.length < 2) {
      errors.name = "Enter your name";
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      errors.email = "Enter a valid email";
    }

    if (!/^[6-9]\d{9}$/.test(mobile)) {
      errors.mobile = "Enter a 10-digit mobile number";
    }

    if (
      pw.length < 8 ||
      !/[a-z]/i.test(pw) ||
      !/\d/.test(pw)
    ) {
      errors.pw = "Use 8+ characters with a letter and a number";
    }

    if (Object.keys(errors).length) {
      return res.status(400).json({ errors });
    }

    if (await User.exists({ email })) {
      return res.status(409).json({
        errors: {
          email: "This email already has an account. Log in instead.",
        },
      });
    }

    if (await User.exists({ mobile })) {
      return res.status(409).json({
        errors: {
          mobile: "This number already has an account. Log in instead.",
        },
      });
    }

    const user = await User.create({
      name,
      email,
      mobile,
      passwordHash: await bcrypt.hash(pw, 10),
    });

    res.json({
      token: sign(user),
      user: pub(user),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not create account",
    });
  }
});

/* ---------- Login ---------- */

app.post("/api/auth/login", async (req, res) => {
  try {
    const id = String(req.body.id || "")
      .trim()
      .toLowerCase();

    const pw = String(req.body.password || "");

    const user = await User.findOne({
      $or: [
        { email: id },
        { mobile: id },
      ],
    });

    if (
      !user ||
      !(await bcrypt.compare(pw, user.passwordHash))
    ) {
      return res.status(401).json({
        errors: {
          all: "Wrong email, mobile number or password",
        },
      });
    }

    if (user.blocked) {
      return res.status(403).json({
        errors: {
          all: "This account has been blocked. Please contact support.",
        },
      });
    }

    res.json({
      token: sign(user),
      user: pub(user),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Login failed",
    });
  }
});

/* ---------- Current User ---------- */

app.get("/api/auth/me", auth, async (req, res) => {
  try {
    const user = await User.findById(req.uid);

    if (!user) {
      return res.status(401).json({
        error: "Account not found",
      });
    }

    res.json({
      user: pub(user),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Could not load account" });
  }
});

/* ---------- Booked Seats ---------- */

app.get("/api/shows/:key/booked", auth, async (req, res) => {
  try {
    const showKey = showKeyOf(req.params.key);
    if (!showKey) return res.status(400).json({ error: "Choose a date from today through the next 6 days." });
    const now = new Date();
    await SeatLock.deleteMany({ showKey, expiresAt: { $lte: now } });
    const locks = await SeatLock.find({ showKey }, "seat user expiresAt booking").lean();
    const myLocks = locks.filter((l) => String(l.user || "") === String(req.uid) && !l.booking);
    const mine = myLocks.map((l) => l.seat);
    const mineExpiresAt = myLocks.length
      ? new Date(Math.min(...myLocks.map((l) => new Date(l.expiresAt).getTime()))).toISOString()
      : null;
    res.json({ seats: locks.map((l) => l.seat), mine, mineExpiresAt });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Could not load booked seats" });
  }
});

app.post("/api/shows/:key/hold", auth, async (req, res) => {
  const showKey = showKeyOf(req.params.key);
  if (!showKey) return res.status(400).json({ error: "Choose a date from today through the next 6 days." });
  const seats = req.body && req.body.seats;
  if (!Array.isArray(seats) || seats.length > 10 || !seats.every((s) => typeof s === "string" && SEAT_RE.test(s)) || new Set(seats).size !== seats.length) {
    return res.status(400).json({ error: "Choose between 1 and 10 valid seats" });
  }

  try {
    const now = new Date();
    await SeatLock.deleteMany({ showKey, expiresAt: { $lte: now } });
    const existingOwnHolds = await SeatLock.find({
      showKey,
      user: req.uid,
      booking: null,
      expiresAt: { $gt: now },
    }, "expiresAt").lean();

    const preservedExpiry = existingOwnHolds.length
      ? new Date(Math.min(...existingOwnHolds.map((h) => new Date(h.expiresAt).getTime())))
      : null;

    await SeatLock.deleteMany({
      showKey,
      user: req.uid,
      booking: null,
    });

    if (!seats.length) {
      return res.json({ held: [], expiresAt: null });
    }

    const conflicts = await SeatLock.find({
      showKey,
      seat: { $in: seats },
    }, "seat").lean();

    if (conflicts.length) {
      return res.status(409).json({
        error: "Some seats are no longer available",
        taken: conflicts.map((x) => x.seat),
      });
    }

    const expiresAt =
      preservedExpiry && preservedExpiry > now
        ? preservedExpiry
        : new Date(Date.now() + 1 * 60 * 1000);

    try {
      await SeatLock.insertMany(
        seats.map((seat) => ({
          showKey,
          seat,
          user: req.uid,
          expiresAt,
        })),
        { ordered: true }
      );
    } catch (e) {
      await SeatLock.deleteMany({
        showKey,
        user: req.uid,
        booking: null,
      });

      if (e.code === 11000) {
        const taken = (
          await SeatLock.find({
            showKey,
            seat: { $in: seats },
          }, "seat").lean()
        ).map((x) => x.seat);

        return res.status(409).json({
          error: "Someone else just selected one or more of these seats",
          taken,
        });
      }

      throw e;
    }

    res.json({
      held: seats,
      expiresAt: expiresAt.toISOString(),
      durationSeconds: 60,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not reserve these seats",
    });
  }
});

app.delete("/api/shows/:key/hold", auth, async (req, res) => {
  try {
    const showKey = showKeyOf(req.params.key);
    if (!showKey) return res.status(400).json({ error: "Choose a date from today through the next 6 days." });

    await SeatLock.deleteMany({
      showKey,
      user: req.uid,
      booking: null,
    });

    res.json({ released: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not release temporary seats",
    });
  }
});

/* ---------- Create Booking ---------- */

app.post("/api/bookings", auth, async (req, res) => {
  try {
    const {
      show,
      movie,
      theatre,
      time,
      seats,
      snacks,
    } = req.body || {};

    if (
      !show ||
      !Array.isArray(seats) ||
      !seats.length ||
      seats.length > 10 ||
      !seats.every((s) => typeof s === "string" && SEAT_RE.test(s)) ||
      new Set(seats).size !== seats.length
    ) {
      return res.status(400).json({
        error: "Invalid booking request",
      });
    }

    const showKey = showKeyOf(show);
    if (!showKey) return res.status(400).json({ error: "Choose a date from today through the next 6 days." });
    const showDate = showKey.slice(showKey.lastIndexOf("|") + 1);

    const snackLines = [];
    const SNACK_PRICES = Object.fromEntries(
      CONFIG.snacks.map((s) => [s.n, s.p])
    );

    if (snacks && typeof snacks !== "object") {
      return res.status(400).json({ error: "Invalid snacks" });
    }

    for (const [name, qty] of Object.entries(snacks || {})) {
      if (!Object.prototype.hasOwnProperty.call(SNACK_PRICES, name)) {
        return res.status(400).json({
          error: `Invalid snack: ${name}`,
        });
      }

      if (!Number.isInteger(qty) || qty < 0 || qty > 20) {
        return res.status(400).json({
          error: `Invalid quantity for ${name}`,
        });
      }

      if (qty > 0) {
        snackLines.push({
          name,
          qty,
          price: SNACK_PRICES[name],
        });
      }
    }

    const snackTotal = snackLines.reduce(
      (sum, snack) => sum + snack.qty * snack.price,
      0
    );

    const seatTotal = seats.reduce((sum, seat) => {
      const rowIndex = seat.charCodeAt(0) - 65;

      const category =
        rowIndex < 3 ? 0 :
          rowIndex < 7 ? 1 :
            rowIndex < 10 ? 2 : 3;

      return sum + CONFIG.prices[category];
    }, 0);

    const subtotal = seatTotal + snackTotal;
    const fee = Math.round(subtotal * SEAT_FEE_RATE);
    const total = subtotal + fee;

    const booking = new Booking({
      user: req.uid,
      ref: "CW" + Math.floor(100000 + Math.random() * 900000),
      showKey,
      movie: String(movie || "").slice(0, 120),
      theatre: String(theatre || "").slice(0, 120),
      time: String(time || "").slice(0, 60),
      showDate,
      seats,
      snacks: snackLines,
      total,
    });

    const now = new Date();
    const activeHoldCount = await SeatLock.countDocuments({
      showKey,
      seat: { $in: seats },
      user: req.uid,
      booking: null,
      expiresAt: { $gt: now },
    });

    if (activeHoldCount !== seats.length) {
      await SeatLock.deleteMany({
        showKey,
        user: req.uid,
        booking: null,
        expiresAt: { $lte: now },
      });

      return res.status(409).json({
        error: "Your 1-minute seat hold has expired. Please select your seats again.",
      });
    }

    const promoted = await SeatLock.updateMany(
      {
        showKey,
        seat: { $in: seats },
        user: req.uid,
        booking: null,
        expiresAt: { $gt: now },
      },
      {
        $set: {
          booking: booking._id,
          expiresAt: null,
        },
      }
    );

    const promotedCount =
      promoted.modifiedCount ??
      promoted.nModified ??
      promoted.n ??
      0;

    if (promotedCount !== seats.length) {
      await SeatLock.deleteMany({ booking: booking._id });

      return res.status(409).json({
        error: "Your seat hold expired or changed. Please select your seats again.",
      });
    }

    try {
      await booking.save();
    } catch (e) {
      await SeatLock.deleteMany({ booking: booking._id });
      console.error(e);

      return res.status(500).json({
        error: "Booking failed",
      });
    }

    await SeatLock.deleteMany({
      showKey,
      user: req.uid,
      booking: null,
    });

    res.json({
      ticket: ticketOf(booking),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Booking failed",
    });
  }
});

/* ---------- My Bookings ---------- */

app.get("/api/bookings/mine", auth, async (req, res) => {
  try {
    const list = await Booking.find({
      user: req.uid,
      status: { $ne: "cancelled" },
    })
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      tickets: list.map(ticketOf),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not load tickets",
    });
  }
});

/* ---------- Admin API ---------- */

const admin = express.Router();

admin.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 600,
  })
);

admin.use(auth, adminOnly);

// Admin-only trailer upload, stored in MongoDB Atlas (GridFS).
const { pipeline } = require("stream/promises");
const trailerBucket = () =>
  new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "trailers" });

const trailerUpload = multer({
  dest: require("os").tmpdir(),
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (_req, file, cb) =>
    /^video\/(mp4|webm|ogg|quicktime)$/.test(file.mimetype)
      ? cb(null, true)
      : cb(new Error("Upload an MP4, WebM, OGG or MOV video")),
});

admin.post("/trailers", (req, res) => {
  trailerUpload.single("trailer")(req, res, async (error) => {
    if (error) return res.status(400).json({ error: error.message });
    if (!req.file) return res.status(400).json({ error: "Choose a trailer video first" });
    try {
      const type = req.file.mimetype;
      const ext = type === "video/quicktime" ? "mov" : type.split("/")[1];
      const stream = trailerBucket().openUploadStream(req.file.originalname, {
        metadata: { contentType: type },
      });
      await pipeline(fs.createReadStream(req.file.path), stream);
      res.status(201).json({ url: "/Cinema/db-" + stream.id + "." + ext, size: req.file.size });
    } catch (e) {
      console.error("Trailer upload:", e.message);
      res.status(502).json({ error: "Trailer upload failed. Check the Render logs." });
    } finally {
      fs.unlink(req.file.path, () => {});
    }
  });
});

admin.get("/me", async (req, res) => {
  try {
    const user = await User.findById(req.uid);
    res.json({
      admin: true,
      user: pub(user),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not load admin",
    });
  }
});

admin.get("/bookings", async (req, res) => {
  try {
    const list = await Booking.find()
      .sort({ createdAt: -1 })
      .limit(2000)
      .populate("user", "name email")
      .lean();

    res.json({
      bookings: list.map(adminBookingOf),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not load bookings",
    });
  }
});

admin.patch("/bookings/:ref", async (req, res) => {
  try {
    const status = req.body && req.body.status;

    if (!["confirmed", "cancelled"].includes(status)) {
      return res.status(400).json({
        error: "Invalid status",
      });
    }

    const b = await Booking.findOne({
      ref: String(req.params.ref),
    });

    if (!b) {
      return res.status(404).json({
        error: "Booking not found",
      });
    }

    if ((b.status || "confirmed") === status) {
      await b.populate("user", "name email");
      return res.json({
        booking: adminBookingOf(b),
      });
    }

    if (status === "cancelled") {
      await SeatLock.deleteMany({
        booking: b._id,
      });
    } else {
      try {
        await SeatLock.insertMany(
          b.seats.map((seat) => ({
            showKey: b.showKey,
            seat,
            booking: b._id,
          })),
          { ordered: true }
        );
      } catch (e) {
        await SeatLock.deleteMany({
          booking: b._id,
        });

        if (e.code === 11000) {
          return res.status(409).json({
            error: "Those seats were booked again, so this booking can’t be restored",
          });
        }

        throw e;
      }
    }

    b.status = status;
    await b.save();
    await b.populate("user", "name email");

    res.json({
      booking: adminBookingOf(b),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not update booking",
    });
  }
});

admin.delete("/bookings/:ref", async (req, res) => {
  try {
    const b = await Booking.findOne({
      ref: String(req.params.ref),
    });

    if (!b) {
      return res.status(404).json({
        error: "Booking not found",
      });
    }

    await SeatLock.deleteMany({
      booking: b._id,
    });

    await b.deleteOne();

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not delete booking",
    });
  }
});

admin.get("/users", async (req, res) => {
  try {
    const [users, counts] = await Promise.all([
      User.find({}, "name email mobile role blocked createdAt")
        .sort({ createdAt: -1 })
        .limit(2000)
        .lean(),

      Booking.aggregate([
        {
          $match: {
            status: { $ne: "cancelled" },
          },
        },
        {
          $group: {
            _id: "$user",
            n: { $sum: 1 },
          },
        },
      ]),
    ]);

    const byUser = new Map(
      counts.map((c) => [String(c._id), c.n])
    );

    res.json({
      users: users.map((u) => ({
        id: String(u._id),
        name: u.name,
        email: u.email,
        mobile: u.mobile,
        role: u.role || "user",
        blocked: !!u.blocked,
        createdAt: u.createdAt,
        bookings: byUser.get(String(u._id)) || 0,
      })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not load users",
    });
  }
});

admin.patch("/users/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const blocked = req.body && req.body.blocked;

    if (!mongoose.isValidObjectId(id) || typeof blocked !== "boolean") {
      return res.status(400).json({
        error: "Invalid request",
      });
    }

    if (String(id) === String(req.uid)) {
      return res.status(400).json({
        error: "You can’t block your own account",
      });
    }

    const u = await User.findById(id);

    if (!u) {
      return res.status(404).json({
        error: "User not found",
      });
    }

    if (u.role === "admin") {
      return res.status(400).json({
        error: "Admin accounts can’t be blocked",
      });
    }

    u.blocked = blocked;
    await u.save();

    res.json({
      ok: true,
      blocked: u.blocked,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not update user",
    });
  }
});

admin.put("/config", async (req, res) => {
  try {
    const r = cleanConfig(req.body);

    if (r.error) {
      return res.status(400).json({
        error: r.error,
      });
    }

    await Setting.findOneAndUpdate(
      { key: "site" },
      { $set: { value: r.value } },
      { upsert: true, new: true }
    );

    CONFIG = r.value;
    res.json(CONFIG);
  } catch (e) {
    console.error(e);
    res.status(500).json({
      error: "Could not save settings",
    });
  }
});

app.use("/api/admin", admin);

/* ---------- Static Files ---------- */
app.get("/Cinema/:name", async (req, res, next) => {
  const m = /^db-([a-f0-9]{24})\.(mp4|webm|ogg|mov)$/.exec(req.params.name);
  if (!m) return next();
  try {
    const id = new mongoose.mongo.ObjectId(m[1]);
    const file = await trailerBucket().find({ _id: id }).next();
    if (!file) return res.sendStatus(404);
    const size = file.length;
    let start = 0, end = size - 1;
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (r && (r[1] || r[2])) {
      if (r[1]) {
        start = Number(r[1]);
        if (r[2]) end = Math.min(Number(r[2]), end);
      } else {
        start = Math.max(size - Number(r[2]), 0);
      }
      if (start > end) return res.status(416).set("Content-Range", "bytes */" + size).end();
      res.status(206).set("Content-Range", "bytes " + start + "-" + end + "/" + size);
    }
    res.set({
      "Content-Type": file.metadata.contentType,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
    });
    if (req.method === "HEAD") return res.end();
    pipeline(trailerBucket().openDownloadStream(id, { start, end: end + 1 }), res).catch(() => {});
  } catch (e) {
    next(e);
  }
});

app.use("/CinemaHD", express.static(path.join(__dirname, "CinemaHD"), { maxAge: "7d" }));
app.use("/CinemaMobile", express.static(path.join(__dirname, "CinemaMobile"), { maxAge: "7d" }));

app.use(
  "/Cinema",
  express.static(
    path.join(__dirname, "Cinema"),
    {
      fallthrough: false,
      acceptRanges: true,
      maxAge: "7d",
    }
  )
);

app.use(
  express.static(path.join(__dirname, "public"))
);

app.get("/", (req, res, next) => {
  res.sendFile(
    path.join(__dirname, "index.html"),
    (err) => {
      if (err) next();
    }
  );
});

app.get("/admin", (req, res, next) => {
  res.sendFile(
    path.join(__dirname, "public", "admin.html"),
    (err) => {
      if (!err) return;

      res.sendFile(
        path.join(__dirname, "admin.html"),
        (err2) => {
          if (err2) next();
        }
      );
    }
  );
});

app.use("/api", (req, res) => {
  res.status(404).json({
    error: "Not found",
  });
});

app.use((req, res) => {
  res.status(404).send("Page not found");
});

/* ---------- Start Server ---------- */

mongoose
  .connect(MONGODB_URI)
  .then(async () => {
    await Promise.all([
      User.init(),
      Booking.init(),
      SeatLock.init(),
      Setting.init(),
    ]);

    await loadConfig();

    if (ADMIN_EMAILS.length) {
      const r = await User.updateMany(
        { email: { $in: ADMIN_EMAILS } },
        { $set: { role: "admin" } }
      );

      console.log(
        `Admin accounts ready: ${r.matchedCount} of ${ADMIN_EMAILS.length} ADMIN_EMAILS found`
      );
    } else {
      console.log(
        "No ADMIN_EMAILS set. Add one to .env to enable the admin panel."
      );
    }

    app.listen(PORT, () => {
      console.log(`Cine World running at http://localhost:${PORT}`);
      console.log(`Admin panel at http://localhost:${PORT}/admin`);
      console.log("Cinema trailers available at /Cinema/");
    });
  })
  .catch((e) => {
    console.error(
      "MongoDB connection failed:",
      e.message
    );

    process.exit(1);
  });