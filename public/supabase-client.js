import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = 'https://dcgkgcrepzzeecimbbor.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_tNGgIk0zdHRgY1WB-hPbrg_JwLP8TwR';
const PYTHON_API_URL = 'http://127.0.0.1:8000';

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

// --- 1. Authentication & Profile ---
export async function getSessionAndProfile() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { session: null, profile: null };

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', session.user.id)
    .maybeSingle();

  return { session, profile };
}

export async function signUpGuest(email, password, fullName, phone) {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: {
        full_name: fullName,
        phone: phone,
      },
    },
  });
  if (error) throw error;
  if (!data.user) throw new Error('Sign-up succeeded, please check your email to confirm.');

  if (data.session) {
    const { error: profileError } = await supabase.from('profiles').upsert({
      id: data.user.id,
      full_name: fullName,
      phone: phone,
      role: 'guest',
    });
    if (profileError) throw profileError;
  }

  return data.user;
}

export async function signInUser(email, password) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data.user;
}

export async function sendPasswordReset(email) {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin,
  });
  if (error) throw error;
}

export async function signOutUser() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

// --- 2. Units & Photos ---
export async function fetchUnitsWithPhotos() {
  const { data, error } = await supabase
    .from('units')
    .select('*, unit_photos(id, photo_url, sort_order)')
    .eq('is_active', true)
    .order('created_at', { ascending: true });

  if (error) throw error;

  return (data || []).map((u) => ({
    ...u,
    unit_photos: (u.unit_photos || []).sort((a, b) => a.sort_order - b.sort_order),
  }));
}

export async function createUnitWithPhoto({
  name,
  tagline,
  maxPax,
  weekdayRate,
  weekendRate,
  checkinTime,
  checkoutTime,
  amenities,
  photoFile,
}) {
  const { data: unit, error: unitError } = await supabase
    .from('units')
    .insert({
      name,
      tagline,
      max_pax: Number(maxPax),
      weekday_rate: Number(weekdayRate),
      weekend_rate: Number(weekendRate),
      checkin_time: checkinTime || '2:00 PM',
      checkout_time: checkoutTime || '12:00 PM',
      amenities,
      is_active: true,
    })
    .select()
    .single();

  if (unitError) throw unitError;

  if (photoFile) {
    await uploadUnitPhoto(unit.id, photoFile, 0);
  }
  return unit;
}

export async function uploadUnitPhoto(unitId, photoFile, sortOrder = 0) {
  const ext = photoFile.name.split('.').pop();
  const filePath = `${unitId}/${Date.now()}.${ext}`;

  const { error: uploadError } = await supabase.storage
    .from('unit-photos')
    .upload(filePath, photoFile, { upsert: false });

  if (uploadError) throw uploadError;

  const { data: publicData } = supabase.storage
    .from('unit-photos')
    .getPublicUrl(filePath);

  const { error: dbError } = await supabase.from('unit_photos').insert({
    unit_id: unitId,
    photo_url: publicData.publicUrl,
    sort_order: sortOrder,
  });

  if (dbError) throw dbError;
  return publicData.publicUrl;
}

// --- 3. Guest Booking + Private Receipt Upload (via FastAPI) ---
export async function checkUnitAvailability(unitId, checkinDate, checkoutDate) {
  const res = await fetch(
    `${PYTHON_API_URL}/api/availability/${unitId}?checkin=${checkinDate}&checkout=${checkoutDate}`
  );
  if (!res.ok) return true;
  const data = await res.json();
  return data.available;
}

export async function submitVerifiedBooking({
  unitId,
  checkinDate,
  checkoutDate,
  pax,
  addons,
  customRequest,
  paymentMethod,
  paymentRef,
  receiptFile,
}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Please log in or sign up before booking.');

  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowedTypes.includes(receiptFile.type)) {
    throw new Error('Please upload a JPG, PNG, or WebP screenshot of your receipt.');
  }
  if (receiptFile.size > 5 * 1024 * 1024) {
    throw new Error('Receipt image must be under 5MB.');
  }

  const ext = receiptFile.name.split('.').pop();
  const filePath = `${session.user.id}/${Date.now()}_receipt.${ext}`;

  const { error: uploadError } = await supabase.storage
    .from('payment-receipts')
    .upload(filePath, receiptFile, { upsert: false });

  if (uploadError) throw uploadError;

  const response = await fetch(`${PYTHON_API_URL}/api/bookings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({
      unit_id: unitId,
      checkin_date: checkinDate,
      checkout_date: checkoutDate,
      pax: Number(pax),
      addons,
      custom_request: customRequest || null,
      payment_method: paymentMethod,
      payment_ref: paymentRef,
      receipt_path: filePath,
    }),
  });

  const result = await response.json();
  if (!response.ok) throw new Error(result.detail || 'Booking submission failed.');
  return result.booking;
}

// --- 4. Bookings & Messages ---
export async function fetchBookings() {
  const { data, error } = await supabase
    .from('bookings')
    .select(`
      *,
      units ( name, checkin_time, checkout_time ),
      profiles ( full_name, phone ),
      booking_messages ( id, sender_role, message, created_at )
    `)
    .order('created_at', { ascending: false });

  if (error) throw error;
  return data || [];
}

export async function sendBookingMessage(bookingId, senderId, senderRole, message) {
  const { data, error } = await supabase
    .from('booking_messages')
    .insert({
      booking_id: bookingId,
      sender_id: senderId,
      sender_role: senderRole,
      message: message.trim(),
    })
    .select()
    .single();

  if (error) throw error;
  return data;
}

// --- 5. Admin Actions (via FastAPI) ---
export async function adminReviewBooking(bookingId, status, adminReply = '') {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch(`${PYTHON_API_URL}/api/admin/bookings/${bookingId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({
      status,
      admin_reply: adminReply.trim() || null,
    }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.detail || 'Could not update booking.');
  return data.booking;
}

export async function fetchReceiptPreviewUrl(receiptPath) {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch(
    `${PYTHON_API_URL}/api/admin/receipt-url?receipt_path=${encodeURIComponent(receiptPath)}`,
    { headers: { Authorization: `Bearer ${session.access_token}` } }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.detail || 'Could not load receipt.');
  return data.signed_url;
}