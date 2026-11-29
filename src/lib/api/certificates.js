import { supabase } from "../supabaseClient.js";

export async function verifyPublicCertificate(codeOrId) {
  const target = String(codeOrId || "").trim();
  if (!target || target.length > 200) return { verified: false, error: "Enter a valid certificate identifier." };
  if (!supabase) return { verified: false, unavailable: true, error: "Certificate verification requires an online connection." };
  const { data, error } = await supabase.rpc("verify_public_certificate", { p_certificate_code: target });
  if (error || !data) throw new Error("Certificate verification is temporarily unavailable. Please retry.");
  return data;
}

/** Fetch persisted certificates; browser samples are never credentials. */
export async function fetchCertificates({ organizationId, userId } = {}) {
  if (!supabase) return [];
  let query = supabase.from("certificates").select("*, courses(title), organizations(name)").order("issued_at", { ascending: false });
  if (organizationId) query = query.eq("organization_id", organizationId);
  if (userId) query = query.eq("user_id", userId);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function issueCertificate({ userId, organizationId, courseId, courseName, customTemplateUrl }) {
  if (!supabase || !userId || !organizationId) throw new Error("Connect the organization and choose a saved member.");
  const { data: id, error } = await supabase.rpc("issue_certificate_directly", { p_user_id: userId, p_organization_id: organizationId, p_title: courseName || "Certificate of Completion", p_course_id: courseId || null, p_file_url: customTemplateUrl || null });
  if (error) throw error;
  if (!id) throw new Error("The server did not confirm certificate issuance.");
  const { data, error: readError } = await supabase.from("certificates").select("*").eq("id", id).single();
  return { success: true, data: readError ? { id } : data };
}

export async function revokeCertificate(certId, reason) {
  if (!supabase || !certId) throw new Error("Connect the organization and choose a saved certificate.");
  const { data, error } = await supabase.from("certificates").update({ is_revoked: true, revoked_reason: reason }).eq("id", certId).select("id").single();
  if (error) throw error;
  if (!data) throw new Error("The server did not confirm certificate revocation.");
  return { success: true };
}
