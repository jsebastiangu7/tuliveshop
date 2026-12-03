#!/usr/bin/env bash
# Arma la carpeta para subir a public_html de SiteGround (tuliveshop.com).
# Uso: bash tools/siteground/build.sh   →  dist/siteground/ y dist/tuliveshop-siteground.zip
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT=dist/siteground
rm -rf "$OUT" && mkdir -p "$OUT/img"
cp public/landing.html "$OUT/index.html"
cp public/legal.html public/region.js public/landing.js public/actions.js public/landing.css \
   public/legal.js public/legal-docs.js public/favicon.ico public/sitemap.xml "$OUT/"
cp public/img/logo.png public/img/og-image.png public/img/icon-192.png public/img/apple-touch-icon.png "$OUT/img/"
cp tools/siteground/.htaccess tools/siteground/robots.txt "$OUT/"
# Verifica que todo lo que piden las páginas esté en la carpeta
for f in $(grep -ohE '(src|href)="/[^"#?]+' "$OUT/index.html" "$OUT/legal.html" | sed -E 's/^(src|href)="\///' | sort -u); do
  [ -z "$f" ] || [ "$f" = "legal" ] || [ -e "$OUT/$f" ] || { echo "Falta $f"; exit 1; }
done
(cd "$OUT" && rm -f ../tuliveshop-siteground.zip && zip -qr ../tuliveshop-siteground.zip . -x '.DS_Store')
echo "Listo: $OUT y dist/tuliveshop-siteground.zip"
