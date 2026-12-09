-- Official QR code of Al-Huda International Sweden, supplied by the owner (bundled asset
-- assets/branding/qr/se.jpg, sha256 733c4ce63815a8d3f757bc0acd902555a3d2e37672da434916f55315a3180206).
-- Decoded payload verified (jsQR, 80–442 px); format information: error correction M, QR version 4.
-- The QR depends on the country only (never on the translation). UK stays a placeholder.
update public.qr_assets
   set storage_path    = 'bundled/qr/se.jpg',
       decoded_payload = 'https://whatsapp.com/channel/0029Vb9AsB7A89MdW56vG32Y',
       ec_level        = 'M',
       status          = 'active'
 where country_code = 'SE' and is_current;
