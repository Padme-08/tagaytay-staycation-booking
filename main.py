import os
from datetime import date, timedelta
from typing import List, Optional
from dotenv import load_dotenv
from fastapi import FastAPI, Depends, HTTPException, Header, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from supabase import create_client, Client

load_dotenv()

SUPABASE_URL = os.environ["SUPABASE_URL"]
SUPABASE_PUBLISHABLE_KEY = os.environ["SUPABASE_PUBLISHABLE_KEY"]
SUPABASE_SERVICE_KEY = os.environ["SUPABASE_SECRET_KEY"]

# Admin client (server-only, never expose to JS)
supabase_admin: Client = create_client(SUPABASE_URL, SUPABASE_SERVICE_KEY)

app = FastAPI(title="Tagaytay Staycation Booking API", docs_url=None, redoc_url=None)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[os.getenv("ALLOWED_ORIGIN", "http://localhost:5500")],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PATCH"],
    allow_headers=["Authorization", "Content-Type"],
)

# Server-controlled add-on catalog (prevents client-side price tampering)
ADDON_PRICES = {
    "gaming_console": 500.00,
    "extra_mattress": 350.00,
    "board_games": 150.00,
    "late_checkout": 600.00,
}

# --- Auth Dependencies ---
def get_current_user(authorization: str = Header(...)):
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Invalid authorization header")
    token = authorization.split(" ", 1)[1]
    try:
        user_resp = supabase_admin.auth.get_user(token)
        if not user_resp or not user_resp.user:
            raise HTTPException(status_code=401, detail="Invalid or expired token")
        return user_resp.user
    except Exception:
        raise HTTPException(status_code=401, detail="Authentication failed")

def require_admin(user=Depends(get_current_user)):
    profile = (
        supabase_admin.table("profiles")
        .select("role")
        .eq("id", user.id)
        .single()
        .execute()
    )
    if not profile.data or profile.data.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return user

# --- Request Schemas ---
class BookingCreateRequest(BaseModel):
    unit_id: str
    checkin_date: date
    checkout_date: date
    pax: int = Field(ge=1, le=20)
    addons: List[str] = []
    custom_request: Optional[str] = Field(default=None, max_length=500)
    payment_method: str = Field(pattern="^(gcash|bank)$")
    payment_ref: str = Field(min_length=4, max_length=60)
    receipt_path: str

class BookingDecisionRequest(BaseModel):
    status: str = Field(pattern="^(approved|rejected)$")
    admin_reply: Optional[str] = Field(default=None, max_length=500)

# --- Helper: Server-Side Price & Date Verification ---
def calculate_stay_total(unit: dict, checkin: date, checkout: date, addons: List[str]) -> float:
    if checkout <= checkin:
        raise HTTPException(status_code=400, detail="Check-out must be after check-in")
    
    total = 0.0
    current = checkin
    while current < checkout:
        # Friday (4) and Saturday (5) nights use Tagaytay weekend rates
        if current.weekday() in (4, 5):
            total += float(unit["weekend_rate"])
        else:
            total += float(unit["weekday_rate"])
        current += timedelta(days=1)

    for addon in addons:
        if addon not in ADDON_PRICES:
            raise HTTPException(status_code=400, detail=f"Unknown add-on: {addon}")
        total += ADDON_PRICES[addon]
    return total

# --- Endpoints ---
@app.get("/api/availability/{unit_id}")
def check_availability(unit_id: str, checkin: date, checkout: date):
    conflicts = (
        supabase_admin.table("bookings")
        .select("id")
        .eq("unit_id", unit_id)
        .eq("status", "approved")
        .lt("checkin_date", checkout.isoformat())
        .gt("checkout_date", checkin.isoformat())
        .execute()
    )
    return {"available": len(conflicts.data) == 0}

@app.post("/api/bookings")
def create_booking(payload: BookingCreateRequest, user=Depends(get_current_user)):
    # 1. Fetch unit & validate pax
    unit_res = (
        supabase_admin.table("units")
        .select("*")
        .eq("id", payload.unit_id)
        .eq("is_active", True)
        .single()
        .execute()
    )
    if not unit_res.data:
        raise HTTPException(status_code=404, detail="Unit not found")
    unit = unit_res.data

    if payload.pax > unit["max_pax"]:
        raise HTTPException(status_code=400, detail=f"Max capacity is {unit['max_pax']} pax")

    # 2. Ensure receipt path belongs to this authenticated user
    if not payload.receipt_path.startswith(f"{user.id}/"):
        raise HTTPException(status_code=403, detail="Invalid receipt path ownership")

    # 3. Check if dates are already approved for another guest
    conflicts = (
        supabase_admin.table("bookings")
        .select("id")
        .eq("unit_id", payload.unit_id)
        .eq("status", "approved")
        .lt("checkin_date", payload.checkout_date.isoformat())
        .gt("checkout_date", payload.checkin_date.isoformat())
        .execute()
    )
    if conflicts.data:
        raise HTTPException(status_code=409, detail="Selected dates are already booked")

    # 4. Compute authoritative total on server
    verified_total = calculate_stay_total(
        unit, payload.checkin_date, payload.checkout_date, payload.addons
    )

    booking_row = {
        "unit_id": payload.unit_id,
        "guest_id": user.id,
        "checkin_date": payload.checkin_date.isoformat(),
        "checkout_date": payload.checkout_date.isoformat(),
        "pax": payload.pax,
        "requested_addons": payload.addons,
        "custom_request": payload.custom_request,
        "total_amount": verified_total,
        "payment_method": payload.payment_method,
        "payment_ref": payload.payment_ref.strip(),
        "receipt_path": payload.receipt_path,
        "status": "pending_verification",
    }
    created = supabase_admin.table("bookings").insert(booking_row).execute()
    return {"booking": created.data[0]}

@app.patch("/api/admin/bookings/{booking_id}")
def review_booking(
    booking_id: str,
    decision: BookingDecisionRequest,
    admin_user=Depends(require_admin),
):
    try:
        updated = (
            supabase_admin.table("bookings")
            .update({"status": decision.status})
            .eq("id", booking_id)
            .execute()
        )
    except Exception as e:
        # Triggers if Postgres exclusion constraint detects an overlap
        raise HTTPException(
            status_code=409,
            detail="Cannot approve: another booking already locked these dates.",
        )

    if decision.admin_reply:
        supabase_admin.table("booking_messages").insert({
            "booking_id": booking_id,
            "sender_id": admin_user.id,
            "sender_role": "admin",
            "message": decision.admin_reply.strip(),
        }).execute()

    return {"booking": updated.data[0]}

@app.get("/api/admin/receipt-url")
def get_signed_receipt_url(receipt_path: str, admin_user=Depends(require_admin)):
    # Generates a temporary 5-minute link so receipts are never permanently public
    signed = supabase_admin.storage.from_("payment-receipts").create_signed_url(
        receipt_path, 300
    )
    return {"signed_url": signed["signedURL"]}