"""Análisis de números de teléfono (offline con libphonenumber) + enlaces de búsqueda manual."""
from __future__ import annotations

from urllib.parse import quote_plus

import phonenumbers
from phonenumbers import PhoneNumberFormat, PhoneNumberType, carrier, geocoder, timezone

from osint.core.models import ModuleResult

DEFAULT_REGION = "ES"  # si el número no lleva prefijo internacional (+34, +33...)

TYPES = {
    PhoneNumberType.MOBILE: "móvil",
    PhoneNumberType.FIXED_LINE: "fijo",
    PhoneNumberType.FIXED_LINE_OR_MOBILE: "fijo o móvil",
    PhoneNumberType.TOLL_FREE: "gratuito",
    PhoneNumberType.PREMIUM_RATE: "tarificación especial",
    PhoneNumberType.VOIP: "VoIP",
    PhoneNumberType.SHARED_COST: "coste compartido",
    PhoneNumberType.PERSONAL_NUMBER: "número personal",
    PhoneNumberType.PAGER: "buscapersonas",
    PhoneNumberType.UAN: "UAN",
    PhoneNumberType.VOICEMAIL: "buzón de voz",
}


async def run(target: str, client) -> ModuleResult:
    res = ModuleResult("phone", target.strip())
    try:
        num = phonenumbers.parse(target, DEFAULT_REGION)
    except phonenumbers.NumberParseException as exc:
        res.error("parseo", str(exc))
        return res

    e164 = phonenumbers.format_number(num, PhoneNumberFormat.E164)
    res.target = e164
    res.add("Número", "Información", {
        "válido": phonenumbers.is_valid_number(num),
        "E.164": e164,
        "internacional": phonenumbers.format_number(num, PhoneNumberFormat.INTERNATIONAL),
        "nacional": phonenumbers.format_number(num, PhoneNumberFormat.NATIONAL),
        "país": phonenumbers.region_code_for_number(num),
        "zona": geocoder.description_for_number(num, "es") or "—",
        "operador_original": carrier.name_for_number(num, "es") or "— (posible portabilidad)",
        "tipo": TYPES.get(phonenumbers.number_type(num), "desconocido"),
        "zonas_horarias": list(timezone.time_zones_for_number(num)),
    }, source="libphonenumber")

    res.entity("phone", e164, "objetivo")
    zone = geocoder.description_for_number(num, "es")
    if zone:
        res.entity("location", zone, "prefijo telefónico", weak=True)

    digits = e164.lstrip("+")
    national = phonenumbers.format_number(num, PhoneNumberFormat.NATIONAL)
    res.add("Comprobación manual", "Búsquedas sugeridas", {
        "Google (E.164)": f"https://www.google.com/search?q={quote_plus(chr(34) + e164 + chr(34))}",
        "Google (formato nacional)": f"https://www.google.com/search?q={quote_plus(chr(34) + national + chr(34))}",
        "WhatsApp": f"https://wa.me/{digits}",
        "Telegram": f"https://t.me/{e164}",
        "Bing": f"https://www.bing.com/search?q={quote_plus(chr(34) + e164 + chr(34))}",
    }, source="enlaces")
    return res
