export async function deleteOrganizationWithClient(client, organizationId) {
  if (!client || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(organizationId || "")) {
    return { success: false, error: "Choose a saved organization and reconnect before deleting it." };
  }
  try {
    const { data, error } = await client.rpc("delete_organization", { p_org_id: organizationId });
    if (error) {
      if (error.code === "PGRST202" || error.code === "42883") {
        return { success: false, error: "Organization deletion is not available yet. Please contact platform support." };
      }
      throw error;
    }
    if (data?.success !== true || data.organization_id !== organizationId) {
      return { success: false, error: data?.error || "The server did not confirm deletion. Refresh the list before retrying." };
    }
    return { success: true, data };
  } catch (error) {
    return { success: false, error: error?.message || "Could not delete organization. Please try again." };
  }
}
