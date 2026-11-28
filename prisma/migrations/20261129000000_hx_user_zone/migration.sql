-- hx_user_zone(tz): a hunter's stored time zone as a name this Postgres
-- accepts in AT TIME ZONE. Phones report old IANA names (Asia/Calcutta,
-- Asia/Saigon, US/Eastern…) that Node accepts but a Postgres built without
-- tzdata's "backward" links (e.g. UAT's) rejects, failing the whole query
-- for every row. Unknown names map to their current name, else the default
-- zone (Asia/Kolkata, as in utils/timezone.js).
CREATE OR REPLACE FUNCTION hx_user_zone(tz text) RETURNS text
LANGUAGE plpgsql STABLE PARALLEL SAFE AS $$
DECLARE
  mapped text;
BEGIN
  IF tz IS NULL OR tz = '' THEN
    RETURN 'Asia/Kolkata';
  END IF;
  BEGIN
    PERFORM now() AT TIME ZONE tz;
    RETURN tz;
  EXCEPTION WHEN invalid_parameter_value THEN
    mapped := CASE tz
      WHEN 'Asia/Calcutta'      THEN 'Asia/Kolkata'
      WHEN 'Asia/Saigon'        THEN 'Asia/Ho_Chi_Minh'
      WHEN 'Asia/Katmandu'      THEN 'Asia/Kathmandu'
      WHEN 'Asia/Rangoon'       THEN 'Asia/Yangon'
      WHEN 'Asia/Dacca'         THEN 'Asia/Dhaka'
      WHEN 'Asia/Thimbu'        THEN 'Asia/Thimphu'
      WHEN 'Asia/Ujung_Pandang' THEN 'Asia/Makassar'
      WHEN 'Asia/Ulan_Bator'    THEN 'Asia/Ulaanbaatar'
      WHEN 'Asia/Macao'         THEN 'Asia/Macau'
      WHEN 'Asia/Chongqing'     THEN 'Asia/Shanghai'
      WHEN 'Asia/Harbin'        THEN 'Asia/Shanghai'
      WHEN 'Asia/Istanbul'      THEN 'Europe/Istanbul'
      WHEN 'Asia/Tel_Aviv'      THEN 'Asia/Jerusalem'
      WHEN 'Europe/Kiev'        THEN 'Europe/Kyiv'
      WHEN 'America/Buenos_Aires' THEN 'America/Argentina/Buenos_Aires'
      WHEN 'America/Indianapolis' THEN 'America/Indiana/Indianapolis'
      WHEN 'America/Louisville' THEN 'America/Kentucky/Louisville'
      WHEN 'Atlantic/Faeroe'    THEN 'Atlantic/Faroe'
      WHEN 'Pacific/Truk'       THEN 'Pacific/Chuuk'
      WHEN 'Pacific/Ponape'     THEN 'Pacific/Pohnpei'
      WHEN 'US/Eastern'         THEN 'America/New_York'
      WHEN 'US/Central'         THEN 'America/Chicago'
      WHEN 'US/Mountain'        THEN 'America/Denver'
      WHEN 'US/Pacific'         THEN 'America/Los_Angeles'
      WHEN 'US/Alaska'          THEN 'America/Anchorage'
      WHEN 'US/Hawaii'          THEN 'Pacific/Honolulu'
      WHEN 'US/Arizona'         THEN 'America/Phoenix'
      WHEN 'Canada/Eastern'     THEN 'America/Toronto'
      WHEN 'Canada/Pacific'     THEN 'America/Vancouver'
      WHEN 'Australia/ACT'      THEN 'Australia/Sydney'
      WHEN 'Australia/NSW'      THEN 'Australia/Sydney'
      WHEN 'GB'                 THEN 'Europe/London'
      ELSE NULL
    END;
    IF mapped IS NOT NULL THEN
      BEGIN
        PERFORM now() AT TIME ZONE mapped;
        RETURN mapped;
      EXCEPTION WHEN invalid_parameter_value THEN
        NULL;
      END;
    END IF;
    RETURN 'Asia/Kolkata';
  END;
END $$;
