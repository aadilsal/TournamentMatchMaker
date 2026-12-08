import { apiGet } from '@/lib/api';

export interface CountryOption {
  name: string;
  iso2: string;
}

export interface IpLocation {
  country: string;
  city: string;
  /** Province or state, when the lookup knows it. */
  region?: string;
}

export async function fetchCountries(): Promise<CountryOption[]> {
  return apiGet<CountryOption[]>('/geo/countries');
}

/** Provinces or states of a country; empty when the source lists none. */
export async function fetchProvinces(country: string): Promise<string[]> {
  return apiGet<string[]>(`/geo/provinces?country=${encodeURIComponent(country)}`);
}

export async function fetchCitiesByCountry(country: string, province?: string): Promise<string[]> {
  const params = new URLSearchParams({ country });
  if (province) params.set('province', province);
  return apiGet<string[]>(`/geo/cities?${params.toString()}`);
}

export async function fetchLocationFromIp(): Promise<IpLocation> {
  return apiGet<IpLocation>('/geo/location');
}

export async function fetchLocationFromCoords(lat: number, lng: number): Promise<IpLocation> {
  const params = new URLSearchParams({
    lat: String(lat),
    lng: String(lng),
  });
  return apiGet<IpLocation>(`/geo/reverse?${params.toString()}`);
}

export async function fetchCityCoords(country: string, city: string): Promise<{ lat: number; lng: number }> {
  const params = new URLSearchParams({ country, city });
  return apiGet<{ lat: number; lng: number }>(`/geo/coords?${params.toString()}`);
}

export function matchCityName(city: string, cities: string[]): string | undefined {
  if (!city) return undefined;
  const exact = cities.find((c) => c === city);
  if (exact) return exact;
  const lower = city.toLowerCase();
  return cities.find((c) => c.toLowerCase() === lower);
}

const COUNTRY_ALIASES: Record<string, string> = {
  'united states': 'United States',
  'united states of america': 'United States',
  usa: 'United States',
  uk: 'United Kingdom',
  'great britain': 'United Kingdom',
  uae: 'United Arab Emirates',
};

export function matchCountryName(country: string, countries: string[]): string | undefined {
  if (!country) return undefined;
  const exact = countries.find((c) => c === country);
  if (exact) return exact;
  const lower = country.toLowerCase();
  const caseInsensitive = countries.find((c) => c.toLowerCase() === lower);
  if (caseInsensitive) return caseInsensitive;
  const alias = COUNTRY_ALIASES[lower];
  if (alias) return countries.find((c) => c === alias);
  return undefined;
}
