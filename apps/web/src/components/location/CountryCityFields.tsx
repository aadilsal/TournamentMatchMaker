import { useEffect, useRef } from 'react';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { matchCityName, matchCountryName } from '@/lib/location-api';
import { useCities, useCountries, useIpLocation, useProvinces } from '@/hooks/useCountriesCities';

interface CountryCityFieldsProps {
  country: string;
  city: string;
  onCountryChange: (country: string) => void;
  onCityChange: (city: string) => void;
  onLocationDetected?: (country: string, city: string) => void;
  autoDetectFromIp?: boolean;
  countryId?: string;
  cityId?: string;
  /** Pass both to ask for a province between country and city. */
  province?: string;
  onProvinceChange?: (province: string) => void;
  provinceId?: string;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

export function CountryCityFields({
  country,
  city,
  onCountryChange,
  onCityChange,
  onLocationDetected,
  autoDetectFromIp = true,
  countryId = 'country',
  cityId = 'city',
  province = '',
  onProvinceChange,
  provinceId = 'province',
}: CountryCityFieldsProps) {
  const ipApplied = useRef(false);
  const pendingIpCity = useRef('');
  const pendingIpRegion = useRef('');
  const onLocationDetectedRef = useRef(onLocationDetected);
  const onCountryChangeRef = useRef(onCountryChange);
  const onCityChangeRef = useRef(onCityChange);
  const onProvinceChangeRef = useRef(onProvinceChange);

  onLocationDetectedRef.current = onLocationDetected;
  onCountryChangeRef.current = onCountryChange;
  onCityChangeRef.current = onCityChange;
  onProvinceChangeRef.current = onProvinceChange;

  const provinceMode = !!onProvinceChange;
  const { data: countries = [], isLoading: countriesLoading, isError: countriesError } = useCountries();
  const { data: provinces = [], isLoading: provincesLoading, isError: provincesError, isSuccess: provincesReady } = useProvinces(country, provinceMode);
  const hasProvinces = provinceMode && provinces.length > 0;
  // With provinces, cities wait for one; a country without provinces lists all its cities.
  const citiesEnabled = !provinceMode || (provincesReady && (!hasProvinces || !!province));
  const { data: cities = [], isLoading: citiesLoadingRaw, isError: citiesError } = useCities(
    country,
    hasProvinces ? province : undefined,
    citiesEnabled
  );
  const citiesLoading = citiesEnabled && citiesLoadingRaw;
  const shouldDetectIp = autoDetectFromIp && !country;
  const { data: ipLocation, isLoading: ipLoading, isError: ipError } = useIpLocation(shouldDetectIp);

  useEffect(() => {
    if (
      !autoDetectFromIp ||
      ipApplied.current ||
      !ipLocation ||
      country ||
      countriesLoading ||
      !countries.length
    ) {
      return;
    }

    const countryNames = countries.map((c) => c.name);
    const matchedCountry = matchCountryName(ipLocation.country, countryNames);
    if (!matchedCountry) return;

    ipApplied.current = true;
    pendingIpCity.current = ipLocation.city || '';
    pendingIpRegion.current = ipLocation.region || '';

    if (onLocationDetectedRef.current) {
      onLocationDetectedRef.current(matchedCountry, '');
    } else {
      onCountryChangeRef.current(matchedCountry);
    }
  }, [autoDetectFromIp, ipLocation, country, countries, countriesLoading]);

  // Detected region picks the province, so the detected city can be matched in its list.
  useEffect(() => {
    if (!provinceMode || !pendingIpRegion.current || !country || !provinces.length || province) return;
    const region = norm(pendingIpRegion.current);
    pendingIpRegion.current = '';
    const match = provinces.find((p) => norm(p) === region) ?? provinces.find((p) => norm(p).includes(region) || region.includes(norm(p)));
    if (match) onProvinceChangeRef.current?.(match);
  }, [provinceMode, provinces, country, province]);

  useEffect(() => {
    if (!pendingIpCity.current || !country || citiesLoading || !cities.length) return;

    const matchedCity = matchCityName(pendingIpCity.current, cities) ?? '';
    pendingIpCity.current = '';

    if (onLocationDetectedRef.current) {
      onLocationDetectedRef.current(country, matchedCity);
    } else if (matchedCity) {
      onCityChangeRef.current(matchedCity);
    }
  }, [country, cities, citiesLoading]);

  useEffect(() => {
    if (!country || citiesLoading || !city || !cities.length) return;
    const match = matchCityName(city, cities);
    if (!match) onCityChangeRef.current('');
    else if (match !== city) onCityChangeRef.current(match);
    // Only re-validate when the city list or country changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cities, citiesLoading, country]);

  const detecting = ipLoading && autoDetectFromIp && !country;
  const countryPlaceholder = countriesLoading
    ? 'Loading countries…'
    : detecting
      ? 'Detecting location…'
      : 'Select country';

  return (
    <div className={provinceMode ? 'grid grid-cols-1 gap-4 items-start sm:grid-cols-3' : 'grid grid-cols-2 gap-4 items-start'}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <Label htmlFor={countryId}>Country</Label>
        <Select
          id={countryId}
          autoComplete="country-name"
          value={country}
          disabled={countriesLoading || detecting}
          onChange={(e) => {
            onCountryChange(e.target.value);
            if (provinceMode) {
              onProvinceChange?.('');
              onCityChange('');
            }
          }}
        >
          <option value="">{countryPlaceholder}</option>
          {countries.map((c) => (
            <option key={c.iso2} value={c.name}>
              {c.name}
            </option>
          ))}
        </Select>
        <p className="min-h-[1.25rem] text-xs text-[var(--color-destructive)]">
          {countriesError ? 'Could not load countries' : ipError && !country ? 'Could not detect location' : ''}
        </p>
      </div>
      {provinceMode && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={provinceId}>Province / state</Label>
          <Select
            id={provinceId}
            autoComplete="address-level1"
            value={province}
            disabled={!country || provincesLoading || (provincesReady && !hasProvinces)}
            onChange={(e) => {
              onProvinceChange?.(e.target.value);
              onCityChange('');
            }}
          >
            <option value="">
              {!country
                ? 'Select country first'
                : provincesLoading
                  ? 'Loading provinces…'
                  : provincesReady && !hasProvinces
                    ? 'Not needed for this country'
                    : 'Select province'}
            </option>
            {provinces.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </Select>
          <p className="min-h-[1.25rem] text-xs text-[var(--color-destructive)]">
            {provincesError && country ? 'Could not load provinces' : ''}
          </p>
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-1.5">
        <Label htmlFor={cityId}>City</Label>
        <Select
          id={cityId}
          autoComplete="address-level2"
          value={city}
          disabled={!country || !citiesEnabled || citiesLoading}
          onChange={(e) => onCityChange(e.target.value)}
        >
          <option value="">
            {!country
              ? 'Select country first'
              : hasProvinces && !province
                ? 'Select province first'
                : citiesLoading
                  ? 'Loading cities…'
                  : 'Select city'}
          </option>
          {cities.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
        <p className="min-h-[1.25rem] text-xs text-[var(--color-destructive)]">
          {citiesError && country ? 'Could not load cities' : ''}
        </p>
      </div>
    </div>
  );
}
