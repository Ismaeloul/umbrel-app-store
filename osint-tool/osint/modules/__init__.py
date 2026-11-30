"""Registro de módulos. Cada módulo expone `async def run(target, client) -> ModuleResult`."""
from osint.modules import company, dorks, domain, email, ip, metadata, phone, username, web

MODULES = {
    "domain": domain.run,
    "ip": ip.run,
    "username": username.run,
    "username-quick": username.run_quick,
    "email": email.run,
    "web": web.run,
    "phone": phone.run,
    "metadata": metadata.run,
    "dorks": dorks.run,
    "company": company.run,
    "company-person": company.run_person,
}
