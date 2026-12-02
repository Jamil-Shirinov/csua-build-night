import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { WeatherResponse } from "../src/schema";

describe("GET /api/weather/:city", () => {
  it("returns the provider forecast for the trimmed city", async () => {
    const forecast = { temperatureC: 18, conditions: "cloudy" };
    const fetchForecast = vi.fn(async (_city: string) => forecast);
    const app = createApp({ upstream: { fetchForecast } });

    const res = await request(app).get(`/api/weather/${encodeURIComponent("  Montréal  ")}`);

    expect(res.status).toBe(200);
    expect(fetchForecast).toHaveBeenCalledWith("Montréal");
    expect(WeatherResponse.parse(res.body)).toMatchObject({ city: "Montréal", ...forecast });
  });

  it.each([
    ["forbidden characters", "<script>"],
    ["only spaces", "   "],
    ["more than 64 characters", "a".repeat(65)],
  ])("rejects a city containing %s without calling the provider", async (_label, city) => {
    const fetchForecast = vi.fn();
    const app = createApp({ upstream: { fetchForecast } });

    const res = await request(app).get(`/api/weather/${encodeURIComponent(city)}`);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid city name" });
    expect(fetchForecast).not.toHaveBeenCalled();
  });

  it("returns a public error when the provider fails", async () => {
    const fetchForecast = vi.fn().mockRejectedValue(new Error("down"));
    const app = createApp({ upstream: { fetchForecast } });

    const res = await request(app).get("/api/weather/Oakland");

    expect(fetchForecast).toHaveBeenCalledWith("Oakland");
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "Forecast provider unavailable" });
  });
});
