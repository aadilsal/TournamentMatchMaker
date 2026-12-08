import { useQuery } from '@tanstack/react-query';
import { fetchCitiesByCountry, fetchCountries, fetchLocationFromIp, fetchProvinces } from '@/lib/location-api';

export function useCountries() {
  return useQuery({
    queryKey: ['countries'],
    queryFn: fetchCountries,
    staleTime: 1000 * 60 * 60 * 24,
  });
}

export function useProvinces(country: string, enabled = true) {
  return useQuery({
    queryKey: ['provinces', country],
    queryFn: () => fetchProvinces(country),
    enabled: enabled && !!country,
    staleTime: 1000 * 60 * 60 * 24,
  });
}

/** Cities of a country, or of one province when it is given. */
export function useCities(country: string, province?: string, enabled = true) {
  return useQuery({
    queryKey: ['cities', country, province ?? ''],
    queryFn: () => fetchCitiesByCountry(country, province),
    enabled: enabled && !!country,
    staleTime: 1000 * 60 * 60,
  });
}

export function useIpLocation(enabled = true) {
  return useQuery({
    queryKey: ['ip-location'],
    queryFn: fetchLocationFromIp,
    enabled,
    staleTime: 1000 * 60 * 30,
    retry: 2,
    refetchOnMount: 'always',
  });
}
