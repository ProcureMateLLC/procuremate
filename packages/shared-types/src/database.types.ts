export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  public: {
    Tables: {
      account_deletion_cases: {
        Row: {
          completed_at: string | null
          completed_steps: number
          created_at: string
          evidence: Json
          id: string
          manifest_sha256: string
          operator_ref: string
          requested_at: string
          retain_until: string
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          completed_at?: string | null
          completed_steps?: number
          created_at?: string
          evidence?: Json
          id: string
          manifest_sha256: string
          operator_ref: string
          requested_at: string
          retain_until: string
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          completed_at?: string | null
          completed_steps?: number
          created_at?: string
          evidence?: Json
          id?: string
          manifest_sha256?: string
          operator_ref?: string
          requested_at?: string
          retain_until?: string
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      account_deletion_requests: {
        Row: {
          requested_at: string
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          requested_at?: string
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          requested_at?: string
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      agent_health: {
        Row: {
          agent_id: string
          organization_id: string
          parked_results: Json
          recognition_fault: string | null
          recognition_ready: boolean | null
          reported_at: string
        }
        Insert: {
          agent_id: string
          organization_id: string
          parked_results?: Json
          recognition_fault?: string | null
          recognition_ready?: boolean | null
          reported_at: string
        }
        Update: {
          agent_id?: string
          organization_id?: string
          parked_results?: Json
          recognition_fault?: string | null
          recognition_ready?: boolean | null
          reported_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_health_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: true
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_health_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      agent_health_hourly: {
        Row: {
          agent_id: string
          counters: Json
          hour: string
          id: string
          organization_id: string
          updated_at: string
        }
        Insert: {
          agent_id: string
          counters?: Json
          hour: string
          id?: string
          organization_id: string
          updated_at?: string
        }
        Update: {
          agent_id?: string
          counters?: Json
          hour?: string
          id?: string
          organization_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_health_hourly_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_health_hourly_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      agent_lifecycle_events: {
        Row: {
          agent_id: string
          agent_version: string | null
          id: string
          kind: string
          occurred_at: string
          organization_id: string
          previous_exit: Json | null
          reason: string | null
          run_id: string
        }
        Insert: {
          agent_id: string
          agent_version?: string | null
          id?: string
          kind: string
          occurred_at?: string
          organization_id: string
          previous_exit?: Json | null
          reason?: string | null
          run_id: string
        }
        Update: {
          agent_id?: string
          agent_version?: string | null
          id?: string
          kind?: string
          occurred_at?: string
          organization_id?: string
          previous_exit?: Json | null
          reason?: string | null
          run_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "agent_lifecycle_events_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "agent_lifecycle_events_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      agents: {
        Row: {
          agent_version: string | null
          created_at: string
          id: string
          last_heartbeat_at: string | null
          last_stop_reason: string | null
          last_stopped_at: string | null
          name: string | null
          organization_id: string | null
          pairing_code: string | null
          pairing_expires_at: string | null
          public_key: string | null
          status: string
          token_hash: string | null
        }
        Insert: {
          agent_version?: string | null
          created_at?: string
          id?: string
          last_heartbeat_at?: string | null
          last_stop_reason?: string | null
          last_stopped_at?: string | null
          name?: string | null
          organization_id?: string | null
          pairing_code?: string | null
          pairing_expires_at?: string | null
          public_key?: string | null
          status?: string
          token_hash?: string | null
        }
        Update: {
          agent_version?: string | null
          created_at?: string
          id?: string
          last_heartbeat_at?: string | null
          last_stop_reason?: string | null
          last_stopped_at?: string | null
          name?: string | null
          organization_id?: string | null
          pairing_code?: string | null
          pairing_expires_at?: string | null
          public_key?: string | null
          status?: string
          token_hash?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "agents_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      ai_call_log: {
        Row: {
          cache_read_tokens: number | null
          cache_write_tokens: number | null
          cost_estimate_usd: number | null
          cost_micros: number | null
          credits: number | null
          funded_by: string | null
          id: string
          input_tokens: number | null
          kind: string | null
          model: string
          occurred_at: string
          organization_id: string
          output_tokens: number | null
          provider: string | null
        }
        Insert: {
          cache_read_tokens?: number | null
          cache_write_tokens?: number | null
          cost_estimate_usd?: number | null
          cost_micros?: number | null
          credits?: number | null
          funded_by?: string | null
          id?: string
          input_tokens?: number | null
          kind?: string | null
          model: string
          occurred_at?: string
          organization_id: string
          output_tokens?: number | null
          provider?: string | null
        }
        Update: {
          cache_read_tokens?: number | null
          cache_write_tokens?: number | null
          cost_estimate_usd?: number | null
          cost_micros?: number | null
          credits?: number | null
          funded_by?: string | null
          id?: string
          input_tokens?: number | null
          kind?: string | null
          model?: string
          occurred_at?: string
          organization_id?: string
          output_tokens?: number | null
          provider?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "ai_call_log_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      ai_credit_purchase: {
        Row: {
          amount_micros: number
          created_at: string
          id: string
          organization_id: string
          stripe_session_id: string
        }
        Insert: {
          amount_micros: number
          created_at?: string
          id?: string
          organization_id: string
          stripe_session_id: string
        }
        Update: {
          amount_micros?: number
          created_at?: string
          id?: string
          organization_id?: string
          stripe_session_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "ai_credit_purchase_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      audit_log: {
        Row: {
          action: Database["public"]["Enums"]["audit_action_t"]
          actor_email: string | null
          actor_role: Database["public"]["Enums"]["user_role_t"] | null
          actor_user_id: string | null
          id: string
          metadata: Json | null
          occurred_at: string
          organization_id: string
          source: Database["public"]["Enums"]["audit_source_t"]
          target_id: string | null
          target_type: string | null
        }
        Insert: {
          action: Database["public"]["Enums"]["audit_action_t"]
          actor_email?: string | null
          actor_role?: Database["public"]["Enums"]["user_role_t"] | null
          actor_user_id?: string | null
          id?: string
          metadata?: Json | null
          occurred_at?: string
          organization_id: string
          source?: Database["public"]["Enums"]["audit_source_t"]
          target_id?: string | null
          target_type?: string | null
        }
        Update: {
          action?: Database["public"]["Enums"]["audit_action_t"]
          actor_email?: string | null
          actor_role?: Database["public"]["Enums"]["user_role_t"] | null
          actor_user_id?: string | null
          id?: string
          metadata?: Json | null
          occurred_at?: string
          organization_id?: string
          source?: Database["public"]["Enums"]["audit_source_t"]
          target_id?: string | null
          target_type?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "audit_log_actor_user_id_fkey"
            columns: ["actor_user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "audit_log_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      automatic_order_policies: {
        Row: {
          authorized_at: string | null
          authorized_by: string | null
          bindings: Json
          config: Json
          mode: string
          organization_id: string
          revision: number
          updated_at: string
          updated_by: string | null
        }
        Insert: {
          authorized_at?: string | null
          authorized_by?: string | null
          bindings: Json
          config: Json
          mode?: string
          organization_id: string
          revision: number
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          authorized_at?: string | null
          authorized_by?: string | null
          bindings?: Json
          config?: Json
          mode?: string
          organization_id?: string
          revision?: number
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "automatic_order_policies_authorized_by_fkey"
            columns: ["authorized_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "automatic_order_policies_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: true
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "automatic_order_policies_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      camera_clip_reads: {
        Row: {
          attempts: number | null
          camera_id: string
          captured_at: string
          catalog_items: number | null
          catalog_truncated: boolean | null
          choices_demoted: number | null
          clip_span_ms: number
          completion_tokens: number | null
          contract: string
          finish_reason: string | null
          frames: number
          id: string
          max_frame_gap_ms: number
          max_tokens: number
          model: string
          movements: number | null
          movements_quantity_unchecked: number | null
          movements_salvaged: number | null
          movements_with_product: number | null
          occurred_at: string
          organization_id: string
          outcome: string
          prompt_tokens: number | null
          provider_ms: number | null
          quality: Json | null
          reasoning_effort: string
          thinking_tokens: number | null
          unusable_reason: string | null
        }
        Insert: {
          attempts?: number | null
          camera_id: string
          captured_at: string
          catalog_items?: number | null
          catalog_truncated?: boolean | null
          choices_demoted?: number | null
          clip_span_ms: number
          completion_tokens?: number | null
          contract: string
          finish_reason?: string | null
          frames: number
          id?: string
          max_frame_gap_ms: number
          max_tokens: number
          model: string
          movements?: number | null
          movements_quantity_unchecked?: number | null
          movements_salvaged?: number | null
          movements_with_product?: number | null
          occurred_at?: string
          organization_id: string
          outcome: string
          prompt_tokens?: number | null
          provider_ms?: number | null
          quality?: Json | null
          reasoning_effort: string
          thinking_tokens?: number | null
          unusable_reason?: string | null
        }
        Update: {
          attempts?: number | null
          camera_id?: string
          captured_at?: string
          catalog_items?: number | null
          catalog_truncated?: boolean | null
          choices_demoted?: number | null
          clip_span_ms?: number
          completion_tokens?: number | null
          contract?: string
          finish_reason?: string | null
          frames?: number
          id?: string
          max_frame_gap_ms?: number
          max_tokens?: number
          model?: string
          movements?: number | null
          movements_quantity_unchecked?: number | null
          movements_salvaged?: number | null
          movements_with_product?: number | null
          occurred_at?: string
          organization_id?: string
          outcome?: string
          prompt_tokens?: number | null
          provider_ms?: number | null
          quality?: Json | null
          reasoning_effort?: string
          thinking_tokens?: number | null
          unusable_reason?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "camera_clip_reads_camera_fkey"
            columns: ["camera_id", "organization_id"]
            isOneToOne: false
            referencedRelation: "cameras"
            referencedColumns: ["id", "organization_id"]
          },
          {
            foreignKeyName: "camera_clip_reads_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      camera_events: {
        Row: {
          ai_confidence: number | null
          ai_raw_response: Json | null
          camera_id: string
          created_at: string
          detected_zone_id: string | null
          detections: Json | null
          id: string
          organization_id: string
          reviewed_at: string | null
          reviewed_by: string | null
          snapshot_url: string | null
          status: Database["public"]["Enums"]["camera_event_status_t"]
          triggered_at: string
        }
        Insert: {
          ai_confidence?: number | null
          ai_raw_response?: Json | null
          camera_id: string
          created_at?: string
          detected_zone_id?: string | null
          detections?: Json | null
          id?: string
          organization_id: string
          reviewed_at?: string | null
          reviewed_by?: string | null
          snapshot_url?: string | null
          status?: Database["public"]["Enums"]["camera_event_status_t"]
          triggered_at: string
        }
        Update: {
          ai_confidence?: number | null
          ai_raw_response?: Json | null
          camera_id?: string
          created_at?: string
          detected_zone_id?: string | null
          detections?: Json | null
          id?: string
          organization_id?: string
          reviewed_at?: string | null
          reviewed_by?: string | null
          snapshot_url?: string | null
          status?: Database["public"]["Enums"]["camera_event_status_t"]
          triggered_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "camera_events_camera_id_fkey"
            columns: ["camera_id"]
            isOneToOne: false
            referencedRelation: "cameras"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_events_detected_zone_id_fkey"
            columns: ["detected_zone_id"]
            isOneToOne: false
            referencedRelation: "zones"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_events_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_events_reviewed_by_fkey"
            columns: ["reviewed_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      camera_health_hourly: {
        Row: {
          agent_id: string
          camera_id: string
          counters: Json
          hour: string
          id: string
          organization_id: string
          updated_at: string
        }
        Insert: {
          agent_id: string
          camera_id: string
          counters?: Json
          hour: string
          id?: string
          organization_id: string
          updated_at?: string
        }
        Update: {
          agent_id?: string
          camera_id?: string
          counters?: Json
          hour?: string
          id?: string
          organization_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "camera_health_hourly_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_health_hourly_camera_org_fkey"
            columns: ["camera_id", "organization_id"]
            isOneToOne: false
            referencedRelation: "cameras"
            referencedColumns: ["id", "organization_id"]
          },
        ]
      }
      camera_reassociations: {
        Row: {
          agent_id: string
          candidate_camera_id: string
          created_at: string
          expected_candidate: Json
          expected_saved: Json
          organization_id: string
          receipt: Json
          request_id: string
          saved_camera_id: string
        }
        Insert: {
          agent_id: string
          candidate_camera_id: string
          created_at?: string
          expected_candidate: Json
          expected_saved: Json
          organization_id: string
          receipt: Json
          request_id: string
          saved_camera_id: string
        }
        Update: {
          agent_id?: string
          candidate_camera_id?: string
          created_at?: string
          expected_candidate?: Json
          expected_saved?: Json
          organization_id?: string
          receipt?: Json
          request_id?: string
          saved_camera_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "camera_reassociations_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_reassociations_candidate_camera_id_fkey"
            columns: ["candidate_camera_id"]
            isOneToOne: true
            referencedRelation: "cameras"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_reassociations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_reassociations_saved_camera_id_fkey"
            columns: ["saved_camera_id"]
            isOneToOne: false
            referencedRelation: "cameras"
            referencedColumns: ["id"]
          },
        ]
      }
      camera_scorecard_runs: {
        Row: {
          id: string
          organization_id: string | null
          query_id: string
          ran_at: string
          repo_commit: string | null
          rows: Json
          sql_version: string
          window_from: string
          window_to: string
        }
        Insert: {
          id?: string
          organization_id?: string | null
          query_id: string
          ran_at?: string
          repo_commit?: string | null
          rows: Json
          sql_version: string
          window_from: string
          window_to: string
        }
        Update: {
          id?: string
          organization_id?: string | null
          query_id?: string
          ran_at?: string
          repo_commit?: string | null
          rows?: Json
          sql_version?: string
          window_from?: string
          window_to?: string
        }
        Relationships: [
          {
            foreignKeyName: "camera_scorecard_runs_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      camera_stock_reviews: {
        Row: {
          agent_ref: string
          camera_id: string
          created_at: string
          created_by: string
          expires_at: string
          id: string
          inventory_revision: number
          monitoring_revision: string
          organization_id: string
          paused_camera_ids: string[]
          receipt: Json | null
          room_id: string
        }
        Insert: {
          agent_ref: string
          camera_id: string
          created_at?: string
          created_by: string
          expires_at?: string
          id?: string
          inventory_revision: number
          monitoring_revision: string
          organization_id: string
          paused_camera_ids?: string[]
          receipt?: Json | null
          room_id: string
        }
        Update: {
          agent_ref?: string
          camera_id?: string
          created_at?: string
          created_by?: string
          expires_at?: string
          id?: string
          inventory_revision?: number
          monitoring_revision?: string
          organization_id?: string
          paused_camera_ids?: string[]
          receipt?: Json | null
          room_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "camera_stock_reviews_agent_ref_fkey"
            columns: ["agent_ref"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_stock_reviews_camera_id_fkey"
            columns: ["camera_id"]
            isOneToOne: false
            referencedRelation: "cameras"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_stock_reviews_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_stock_reviews_room_id_fkey"
            columns: ["room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
        ]
      }
      camera_stock_state: {
        Row: {
          capture_epoch: string | null
          inventory_revision: number
          organization_id: string
          room_id: string
        }
        Insert: {
          capture_epoch?: string | null
          inventory_revision?: number
          organization_id: string
          room_id: string
        }
        Update: {
          capture_epoch?: string | null
          inventory_revision?: number
          organization_id?: string
          room_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "camera_stock_state_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "camera_stock_state_room_id_fkey"
            columns: ["room_id"]
            isOneToOne: true
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
        ]
      }
      cameras: {
        Row: {
          agent_id: string | null
          agent_ref: string | null
          brand: string | null
          connection_credentials: string | null
          connection_type: Database["public"]["Enums"]["camera_connection_t"]
          created_at: string
          credential_trial:
            | Database["public"]["Enums"]["camera_credential_trial_t"]
            | null
          device_info: Json | null
          discovered_at: string | null
          discovery_method:
            | Database["public"]["Enums"]["camera_discovery_method_t"]
            | null
          frame_egress_acknowledged_at: string | null
          frame_egress_acknowledged_by: string | null
          frame_egress_consent_version: string | null
          id: string
          ip_address: string | null
          label: string | null
          last_capture_failure_at: string | null
          last_capture_failure_reason: string | null
          last_seen_at: string | null
          mac_address: string | null
          model: string | null
          needs_credentials: boolean
          onvif_profile_token: string | null
          onvif_service_url: string | null
          organization_id: string
          pause_confirmed_at: string | null
          paused_at: string | null
          room_id: string | null
          rtsp_url: string | null
          source: string
          status: Database["public"]["Enums"]["camera_status_t"]
        }
        Insert: {
          agent_id?: string | null
          agent_ref?: string | null
          brand?: string | null
          connection_credentials?: string | null
          connection_type: Database["public"]["Enums"]["camera_connection_t"]
          created_at?: string
          credential_trial?:
            | Database["public"]["Enums"]["camera_credential_trial_t"]
            | null
          device_info?: Json | null
          discovered_at?: string | null
          discovery_method?:
            | Database["public"]["Enums"]["camera_discovery_method_t"]
            | null
          frame_egress_acknowledged_at?: string | null
          frame_egress_acknowledged_by?: string | null
          frame_egress_consent_version?: string | null
          id?: string
          ip_address?: string | null
          label?: string | null
          last_capture_failure_at?: string | null
          last_capture_failure_reason?: string | null
          last_seen_at?: string | null
          mac_address?: string | null
          model?: string | null
          needs_credentials?: boolean
          onvif_profile_token?: string | null
          onvif_service_url?: string | null
          organization_id: string
          pause_confirmed_at?: string | null
          paused_at?: string | null
          room_id?: string | null
          rtsp_url?: string | null
          source?: string
          status?: Database["public"]["Enums"]["camera_status_t"]
        }
        Update: {
          agent_id?: string | null
          agent_ref?: string | null
          brand?: string | null
          connection_credentials?: string | null
          connection_type?: Database["public"]["Enums"]["camera_connection_t"]
          created_at?: string
          credential_trial?:
            | Database["public"]["Enums"]["camera_credential_trial_t"]
            | null
          device_info?: Json | null
          discovered_at?: string | null
          discovery_method?:
            | Database["public"]["Enums"]["camera_discovery_method_t"]
            | null
          frame_egress_acknowledged_at?: string | null
          frame_egress_acknowledged_by?: string | null
          frame_egress_consent_version?: string | null
          id?: string
          ip_address?: string | null
          label?: string | null
          last_capture_failure_at?: string | null
          last_capture_failure_reason?: string | null
          last_seen_at?: string | null
          mac_address?: string | null
          model?: string | null
          needs_credentials?: boolean
          onvif_profile_token?: string | null
          onvif_service_url?: string | null
          organization_id?: string
          pause_confirmed_at?: string | null
          paused_at?: string | null
          room_id?: string | null
          rtsp_url?: string | null
          source?: string
          status?: Database["public"]["Enums"]["camera_status_t"]
        }
        Relationships: [
          {
            foreignKeyName: "cameras_agent_ref_fkey"
            columns: ["agent_ref"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "cameras_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "cameras_room_same_organization_fkey"
            columns: ["room_id", "organization_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id", "organization_id"]
          },
        ]
      }
      canonical_items: {
        Row: {
          alt_names: string[]
          canonical_name: string
          category: string
          created_at: string
          id: string
          identifiers: Json | null
          unit_of_measure: string
          vertical: Database["public"]["Enums"]["vertical_t"]
        }
        Insert: {
          alt_names?: string[]
          canonical_name: string
          category: string
          created_at?: string
          id?: string
          identifiers?: Json | null
          unit_of_measure?: string
          vertical: Database["public"]["Enums"]["vertical_t"]
        }
        Update: {
          alt_names?: string[]
          canonical_name?: string
          category?: string
          created_at?: string
          id?: string
          identifiers?: Json | null
          unit_of_measure?: string
          vertical?: Database["public"]["Enums"]["vertical_t"]
        }
        Relationships: []
      }
      canonical_redirects: {
        Row: {
          created_at: string
          created_by: string | null
          from_canonical_item_id: string
          organization_id: string
          to_canonical_item_id: string
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          from_canonical_item_id: string
          organization_id: string
          to_canonical_item_id: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          from_canonical_item_id?: string
          organization_id?: string
          to_canonical_item_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "canonical_redirects_from_canonical_item_id_fkey"
            columns: ["from_canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "canonical_redirects_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "canonical_redirects_to_canonical_item_id_fkey"
            columns: ["to_canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
        ]
      }
      chat_memories: {
        Row: {
          content: string
          created_at: string
          deleted_at: string | null
          id: string
          organization_id: string
          updated_at: string
          user_id: string
        }
        Insert: {
          content: string
          created_at?: string
          deleted_at?: string | null
          id?: string
          organization_id: string
          updated_at?: string
          user_id: string
        }
        Update: {
          content?: string
          created_at?: string
          deleted_at?: string | null
          id?: string
          organization_id?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "chat_memories_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "chat_memories_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      chat_messages: {
        Row: {
          content: string
          created_at: string
          id: string
          organization_id: string
          payload: Json | null
          role: string
          thread_id: string
        }
        Insert: {
          content: string
          created_at?: string
          id?: string
          organization_id: string
          payload?: Json | null
          role: string
          thread_id: string
        }
        Update: {
          content?: string
          created_at?: string
          id?: string
          organization_id?: string
          payload?: Json | null
          role?: string
          thread_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "chat_messages_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "chat_messages_thread_id_fkey"
            columns: ["thread_id"]
            isOneToOne: false
            referencedRelation: "chat_threads"
            referencedColumns: ["id"]
          },
        ]
      }
      chat_threads: {
        Row: {
          archived: boolean
          created_at: string
          created_by: string
          id: string
          last_message_at: string | null
          last_message_preview: string | null
          organization_id: string
          pinned: boolean
          title: string
          updated_at: string
        }
        Insert: {
          archived?: boolean
          created_at?: string
          created_by: string
          id?: string
          last_message_at?: string | null
          last_message_preview?: string | null
          organization_id: string
          pinned?: boolean
          title?: string
          updated_at?: string
        }
        Update: {
          archived?: boolean
          created_at?: string
          created_by?: string
          id?: string
          last_message_at?: string | null
          last_message_preview?: string | null
          organization_id?: string
          pinned?: boolean
          title?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "chat_threads_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "chat_threads_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      delivery_exceptions: {
        Row: {
          claim_id: string
          created_at: string
          created_by: string
          expected_quantity: number
          id: string
          kind: string
          notes: string
          organization_id: string
          recommendation_id: string
          rejected_quantity: number
          resolution_note: string | null
          resolved_at: string | null
          usable_quantity: number
        }
        Insert: {
          claim_id: string
          created_at?: string
          created_by: string
          expected_quantity: number
          id?: string
          kind: string
          notes?: string
          organization_id: string
          recommendation_id: string
          rejected_quantity: number
          resolution_note?: string | null
          resolved_at?: string | null
          usable_quantity: number
        }
        Update: {
          claim_id?: string
          created_at?: string
          created_by?: string
          expected_quantity?: number
          id?: string
          kind?: string
          notes?: string
          organization_id?: string
          recommendation_id?: string
          rejected_quantity?: number
          resolution_note?: string | null
          resolved_at?: string | null
          usable_quantity?: number
        }
        Relationships: [
          {
            foreignKeyName: "delivery_exceptions_claim_id_fkey"
            columns: ["claim_id"]
            isOneToOne: true
            referencedRelation: "mobile_write_commits"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_exceptions_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_exceptions_recommendation_id_fkey"
            columns: ["recommendation_id"]
            isOneToOne: false
            referencedRelation: "recommendations"
            referencedColumns: ["id"]
          },
        ]
      }
      device_tokens: {
        Row: {
          created_at: string
          id: string
          last_seen_at: string
          organization_id: string
          platform: string
          token: string
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          last_seen_at?: string
          organization_id: string
          platform: string
          token: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          last_seen_at?: string
          organization_id?: string
          platform?: string
          token?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "device_tokens_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      discrepancies: {
        Row: {
          created_at: string
          expected_value: number | null
          id: string
          inventory_item_id: string
          notes: string | null
          observed_value: number | null
          organization_id: string
          status: Database["public"]["Enums"]["discrepancy_status_t"]
          type: Database["public"]["Enums"]["discrepancy_type_t"]
        }
        Insert: {
          created_at?: string
          expected_value?: number | null
          id?: string
          inventory_item_id: string
          notes?: string | null
          observed_value?: number | null
          organization_id: string
          status?: Database["public"]["Enums"]["discrepancy_status_t"]
          type: Database["public"]["Enums"]["discrepancy_type_t"]
        }
        Update: {
          created_at?: string
          expected_value?: number | null
          id?: string
          inventory_item_id?: string
          notes?: string | null
          observed_value?: number | null
          organization_id?: string
          status?: Database["public"]["Enums"]["discrepancy_status_t"]
          type?: Database["public"]["Enums"]["discrepancy_type_t"]
        }
        Relationships: [
          {
            foreignKeyName: "discrepancies_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "discrepancies_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      email_suppressions: {
        Row: {
          created_at: string
          email: string
          reason: string
        }
        Insert: {
          created_at?: string
          email: string
          reason: string
        }
        Update: {
          created_at?: string
          email?: string
          reason?: string
        }
        Relationships: []
      }
      guest_tos_acknowledgments: {
        Row: {
          accepted_at: string
          id: string
          organization_id: string
          room_id: string | null
          submitter_name: string
          tos_version: number
        }
        Insert: {
          accepted_at?: string
          id?: string
          organization_id: string
          room_id?: string | null
          submitter_name: string
          tos_version: number
        }
        Update: {
          accepted_at?: string
          id?: string
          organization_id?: string
          room_id?: string | null
          submitter_name?: string
          tos_version?: number
        }
        Relationships: [
          {
            foreignKeyName: "guest_tos_acknowledgments_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "guest_tos_acknowledgments_room_id_fkey"
            columns: ["room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
        ]
      }
      inference_results: {
        Row: {
          agent_ref: string | null
          agent_request_id: string | null
          camera_id: string
          captured_at: string
          catalog_model: string | null
          catalog_policy_id: string | null
          catalog_version: string | null
          created_at: string
          deltas: Json
          detections: Json
          id: string
          local_evidence_pairs: number
          monitoring_config_revision: string | null
          organization_id: string
          pending_deltas: Json | null
          reviewed_at: string | null
          reviewed_by: string | null
          source_monitoring_box: Json | null
          source_room_id: string | null
          status: string
          summary: Json
          thumbnail_path: string | null
          thumbnail_url: string | null
          workflow_id: string | null
        }
        Insert: {
          agent_ref?: string | null
          agent_request_id?: string | null
          camera_id: string
          captured_at: string
          catalog_model?: string | null
          catalog_policy_id?: string | null
          catalog_version?: string | null
          created_at?: string
          deltas?: Json
          detections?: Json
          id?: string
          local_evidence_pairs?: number
          monitoring_config_revision?: string | null
          organization_id: string
          pending_deltas?: Json | null
          reviewed_at?: string | null
          reviewed_by?: string | null
          source_monitoring_box?: Json | null
          source_room_id?: string | null
          status?: string
          summary?: Json
          thumbnail_path?: string | null
          thumbnail_url?: string | null
          workflow_id?: string | null
        }
        Update: {
          agent_ref?: string | null
          agent_request_id?: string | null
          camera_id?: string
          captured_at?: string
          catalog_model?: string | null
          catalog_policy_id?: string | null
          catalog_version?: string | null
          created_at?: string
          deltas?: Json
          detections?: Json
          id?: string
          local_evidence_pairs?: number
          monitoring_config_revision?: string | null
          organization_id?: string
          pending_deltas?: Json | null
          reviewed_at?: string | null
          reviewed_by?: string | null
          source_monitoring_box?: Json | null
          source_room_id?: string | null
          status?: string
          summary?: Json
          thumbnail_path?: string | null
          thumbnail_url?: string | null
          workflow_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "inference_results_agent_ref_fkey"
            columns: ["agent_ref"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inference_results_camera_id_fkey"
            columns: ["camera_id"]
            isOneToOne: false
            referencedRelation: "cameras"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inference_results_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      inventory_changes: {
        Row: {
          camera_event_id: string | null
          consumption_context: Json | null
          consumption_eligible: boolean | null
          consumption_subtype: string | null
          created_at: string
          created_by: string | null
          id: string
          inference_result_id: string | null
          inventory_item_id: string
          is_historical: boolean
          notes: string | null
          organization_id: string
          quantity_delta: number
          source: Database["public"]["Enums"]["inventory_change_source_t"]
          source_business_date: string | null
          source_effective_at: string | null
          source_intake_id: string | null
          transfer_id: string | null
          undo_of_change_id: string | null
        }
        Insert: {
          camera_event_id?: string | null
          consumption_context?: Json | null
          consumption_eligible?: boolean | null
          consumption_subtype?: string | null
          created_at?: string
          created_by?: string | null
          id?: string
          inference_result_id?: string | null
          inventory_item_id: string
          is_historical?: boolean
          notes?: string | null
          organization_id: string
          quantity_delta: number
          source: Database["public"]["Enums"]["inventory_change_source_t"]
          source_business_date?: string | null
          source_effective_at?: string | null
          source_intake_id?: string | null
          transfer_id?: string | null
          undo_of_change_id?: string | null
        }
        Update: {
          camera_event_id?: string | null
          consumption_context?: Json | null
          consumption_eligible?: boolean | null
          consumption_subtype?: string | null
          created_at?: string
          created_by?: string | null
          id?: string
          inference_result_id?: string | null
          inventory_item_id?: string
          is_historical?: boolean
          notes?: string | null
          organization_id?: string
          quantity_delta?: number
          source?: Database["public"]["Enums"]["inventory_change_source_t"]
          source_business_date?: string | null
          source_effective_at?: string | null
          source_intake_id?: string | null
          transfer_id?: string | null
          undo_of_change_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "inventory_changes_camera_event_id_fkey"
            columns: ["camera_event_id"]
            isOneToOne: false
            referencedRelation: "camera_events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_changes_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_changes_inference_result_id_fkey"
            columns: ["inference_result_id"]
            isOneToOne: false
            referencedRelation: "inference_results"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_changes_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_changes_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_changes_source_intake_id_fkey"
            columns: ["source_intake_id"]
            isOneToOne: false
            referencedRelation: "source_intake"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_changes_transfer_id_fkey"
            columns: ["transfer_id"]
            isOneToOne: false
            referencedRelation: "transfers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_changes_undo_of_change_id_fkey"
            columns: ["undo_of_change_id"]
            isOneToOne: false
            referencedRelation: "inventory_changes"
            referencedColumns: ["id"]
          },
        ]
      }
      inventory_conflicts: {
        Row: {
          conflict_type: Database["public"]["Enums"]["conflict_type_t"]
          id: string
          inventory_item_id: string
          opened_at: string
          organization_id: string
          resolution: Json | null
          resolved_at: string | null
          resolved_by: string | null
          value_a: Json
          value_b: Json
        }
        Insert: {
          conflict_type: Database["public"]["Enums"]["conflict_type_t"]
          id?: string
          inventory_item_id: string
          opened_at?: string
          organization_id: string
          resolution?: Json | null
          resolved_at?: string | null
          resolved_by?: string | null
          value_a: Json
          value_b: Json
        }
        Update: {
          conflict_type?: Database["public"]["Enums"]["conflict_type_t"]
          id?: string
          inventory_item_id?: string
          opened_at?: string
          organization_id?: string
          resolution?: Json | null
          resolved_at?: string | null
          resolved_by?: string | null
          value_a?: Json
          value_b?: Json
        }
        Relationships: [
          {
            foreignKeyName: "inventory_conflicts_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_conflicts_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_conflicts_resolved_by_fkey"
            columns: ["resolved_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      inventory_items: {
        Row: {
          brand: string | null
          canonical_item_id: string | null
          category: string | null
          conflict_open_id: string | null
          created_at: string
          display_name: string
          id: string
          last_updated_at: string
          organization_id: string
          primary_vendor: string | null
          quantity_on_hand: number
          removed_at: string | null
          removed_by: string | null
          removed_reason: string | null
          reorder_point: number | null
          reorder_point_source: string | null
          room_id: string | null
          source_breakdown: Json
          unit: string | null
          unit_cost: number | null
          urgency_frozen: boolean
          zone_id: string | null
        }
        Insert: {
          brand?: string | null
          canonical_item_id?: string | null
          category?: string | null
          conflict_open_id?: string | null
          created_at?: string
          display_name: string
          id?: string
          last_updated_at?: string
          organization_id: string
          primary_vendor?: string | null
          quantity_on_hand?: number
          removed_at?: string | null
          removed_by?: string | null
          removed_reason?: string | null
          reorder_point?: number | null
          reorder_point_source?: string | null
          room_id?: string | null
          source_breakdown?: Json
          unit?: string | null
          unit_cost?: number | null
          urgency_frozen?: boolean
          zone_id?: string | null
        }
        Update: {
          brand?: string | null
          canonical_item_id?: string | null
          category?: string | null
          conflict_open_id?: string | null
          created_at?: string
          display_name?: string
          id?: string
          last_updated_at?: string
          organization_id?: string
          primary_vendor?: string | null
          quantity_on_hand?: number
          removed_at?: string | null
          removed_by?: string | null
          removed_reason?: string | null
          reorder_point?: number | null
          reorder_point_source?: string | null
          room_id?: string | null
          source_breakdown?: Json
          unit?: string | null
          unit_cost?: number | null
          urgency_frozen?: boolean
          zone_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "inventory_items_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_items_conflict_open_id_fkey"
            columns: ["conflict_open_id"]
            isOneToOne: false
            referencedRelation: "inventory_conflicts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_items_location_id_fkey"
            columns: ["room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_items_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_items_removed_by_fkey"
            columns: ["removed_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "inventory_items_zone_id_fkey"
            columns: ["zone_id"]
            isOneToOne: false
            referencedRelation: "zones"
            referencedColumns: ["id"]
          },
        ]
      }
      invitations: {
        Row: {
          accepted_at: string | null
          created_at: string
          email: string
          expires_at: string
          id: string
          inviter_user_id: string | null
          organization_id: string
          role: Database["public"]["Enums"]["user_role_t"]
          status: Database["public"]["Enums"]["invitation_status_t"]
          token: string
        }
        Insert: {
          accepted_at?: string | null
          created_at?: string
          email: string
          expires_at?: string
          id?: string
          inviter_user_id?: string | null
          organization_id: string
          role?: Database["public"]["Enums"]["user_role_t"]
          status?: Database["public"]["Enums"]["invitation_status_t"]
          token?: string
        }
        Update: {
          accepted_at?: string | null
          created_at?: string
          email?: string
          expires_at?: string
          id?: string
          inviter_user_id?: string | null
          organization_id?: string
          role?: Database["public"]["Enums"]["user_role_t"]
          status?: Database["public"]["Enums"]["invitation_status_t"]
          token?: string
        }
        Relationships: [
          {
            foreignKeyName: "invitations_inviter_user_id_fkey"
            columns: ["inviter_user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invitations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_capture_reviews: {
        Row: {
          checked_source: boolean
          choices: Json
          created_by: string
          document: Json
          id: string
          organization_id: string
          original_document: Json
          payment_evidence_checked: boolean
          purpose: string
          result: Json | null
          revision: number
          source_hash: string
          source_path: string
          state: string
          updated_at: string
        }
        Insert: {
          checked_source?: boolean
          choices?: Json
          created_by: string
          document: Json
          id: string
          organization_id: string
          original_document: Json
          payment_evidence_checked?: boolean
          purpose?: string
          result?: Json | null
          revision?: number
          source_hash: string
          source_path: string
          state?: string
          updated_at?: string
        }
        Update: {
          checked_source?: boolean
          choices?: Json
          created_by?: string
          document?: Json
          id?: string
          organization_id?: string
          original_document?: Json
          payment_evidence_checked?: boolean
          purpose?: string
          result?: Json | null
          revision?: number
          source_hash?: string
          source_path?: string
          state?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoice_capture_reviews_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoice_capture_reviews_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_capture_write_receipts: {
        Row: {
          input_hash: string
          receipt: Json
          request_id: string
          review_id: string
        }
        Insert: {
          input_hash: string
          receipt: Json
          request_id: string
          review_id: string
        }
        Update: {
          input_hash?: string
          receipt?: Json
          request_id?: string
          review_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoice_capture_write_receipts_review_id_fkey"
            columns: ["review_id"]
            isOneToOne: false
            referencedRelation: "invoice_capture_reviews"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_purchase_reviews: {
        Row: {
          command_hash: string
          invoice_id: string
          manual_record_hash: string | null
          organization_id: string
          receipt: Json
          review_input: Json
          reviewed_at: string
          reviewed_by: string
          source_hash: string | null
          state: string
        }
        Insert: {
          command_hash: string
          invoice_id: string
          manual_record_hash?: string | null
          organization_id: string
          receipt: Json
          review_input: Json
          reviewed_at?: string
          reviewed_by: string
          source_hash?: string | null
          state: string
        }
        Update: {
          command_hash?: string
          invoice_id?: string
          manual_record_hash?: string | null
          organization_id?: string
          receipt?: Json
          review_input?: Json
          reviewed_at?: string
          reviewed_by?: string
          source_hash?: string | null
          state?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoice_purchase_reviews_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: true
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoice_purchase_reviews_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoice_purchase_reviews_reviewed_by_fkey"
            columns: ["reviewed_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      invoices: {
        Row: {
          category: string | null
          created_at: string
          error_message: string | null
          extend_workflow_run_id: string | null
          extracted_at: string | null
          file_url: string | null
          id: string
          invoice_date: string
          kind: Database["public"]["Enums"]["invoice_kind_t"]
          ocr_status: Database["public"]["Enums"]["ocr_status_t"]
          organization_id: string
          paid_at: string | null
          parsed_lines: Json | null
          review_status: Database["public"]["Enums"]["review_status_t"]
          total_amount: number | null
          uploaded_by: string | null
          vendor_name: string
        }
        Insert: {
          category?: string | null
          created_at?: string
          error_message?: string | null
          extend_workflow_run_id?: string | null
          extracted_at?: string | null
          file_url?: string | null
          id?: string
          invoice_date: string
          kind?: Database["public"]["Enums"]["invoice_kind_t"]
          ocr_status?: Database["public"]["Enums"]["ocr_status_t"]
          organization_id: string
          paid_at?: string | null
          parsed_lines?: Json | null
          review_status?: Database["public"]["Enums"]["review_status_t"]
          total_amount?: number | null
          uploaded_by?: string | null
          vendor_name: string
        }
        Update: {
          category?: string | null
          created_at?: string
          error_message?: string | null
          extend_workflow_run_id?: string | null
          extracted_at?: string | null
          file_url?: string | null
          id?: string
          invoice_date?: string
          kind?: Database["public"]["Enums"]["invoice_kind_t"]
          ocr_status?: Database["public"]["Enums"]["ocr_status_t"]
          organization_id?: string
          paid_at?: string | null
          parsed_lines?: Json | null
          review_status?: Database["public"]["Enums"]["review_status_t"]
          total_amount?: number | null
          uploaded_by?: string | null
          vendor_name?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoices_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_uploaded_by_fkey"
            columns: ["uploaded_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      item_appearances: {
        Row: {
          canonical_item_id: string
          created_at: string
          created_by: string | null
          embedding: number[]
          embedding_model: string
          id: string
          organization_id: string
          source: string
          storage_key: string | null
        }
        Insert: {
          canonical_item_id: string
          created_at?: string
          created_by?: string | null
          embedding: number[]
          embedding_model: string
          id?: string
          organization_id: string
          source: string
          storage_key?: string | null
        }
        Update: {
          canonical_item_id?: string
          created_at?: string
          created_by?: string | null
          embedding?: number[]
          embedding_model?: string
          id?: string
          organization_id?: string
          source?: string
          storage_key?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "item_appearances_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "item_appearances_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "item_appearances_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      item_identifiers: {
        Row: {
          canonical_item_id: string
          created_at: string
          id: string
          identifier_type: Database["public"]["Enums"]["identifier_type_t"]
          identifier_value: string
          is_curated: boolean
          organization_id: string | null
          selected_listing: Json | null
          source: string
          vendor_id: string | null
          verified_at: string | null
        }
        Insert: {
          canonical_item_id: string
          created_at?: string
          id?: string
          identifier_type: Database["public"]["Enums"]["identifier_type_t"]
          identifier_value: string
          is_curated?: boolean
          organization_id?: string | null
          selected_listing?: Json | null
          source: string
          vendor_id?: string | null
          verified_at?: string | null
        }
        Update: {
          canonical_item_id?: string
          created_at?: string
          id?: string
          identifier_type?: Database["public"]["Enums"]["identifier_type_t"]
          identifier_value?: string
          is_curated?: boolean
          organization_id?: string | null
          selected_listing?: Json | null
          source?: string
          vendor_id?: string | null
          verified_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "item_identifiers_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "item_identifiers_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "item_identifiers_vendor_id_fkey"
            columns: ["vendor_id"]
            isOneToOne: false
            referencedRelation: "vendors"
            referencedColumns: ["id"]
          },
        ]
      }
      locations: {
        Row: {
          address: string | null
          address_line1: string | null
          address_line2: string | null
          city: string | null
          created_at: string
          id: string
          name: string
          organization_id: string
          phone: string | null
          postal_code: string | null
          ship_to_name: string | null
          sort_order: number
          state: string | null
          updated_at: string
        }
        Insert: {
          address?: string | null
          address_line1?: string | null
          address_line2?: string | null
          city?: string | null
          created_at?: string
          id?: string
          name: string
          organization_id: string
          phone?: string | null
          postal_code?: string | null
          ship_to_name?: string | null
          sort_order?: number
          state?: string | null
          updated_at?: string
        }
        Update: {
          address?: string | null
          address_line1?: string | null
          address_line2?: string | null
          city?: string | null
          created_at?: string
          id?: string
          name?: string
          organization_id?: string
          phone?: string | null
          postal_code?: string | null
          ship_to_name?: string | null
          sort_order?: number
          state?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "locations_organization_id_fkey1"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      mailbox_oauth_states: {
        Row: {
          binding_hash: string | null
          challenge: string
          connection_generation: number | null
          connection_id: string | null
          consent: Json
          consumed_at: string | null
          created_at: string
          expires_at: string
          organization_id: string
          state_hash: string
          user_id: string
        }
        Insert: {
          binding_hash?: string | null
          challenge: string
          connection_generation?: number | null
          connection_id?: string | null
          consent: Json
          consumed_at?: string | null
          created_at?: string
          expires_at?: string
          organization_id: string
          state_hash: string
          user_id: string
        }
        Update: {
          binding_hash?: string | null
          challenge?: string
          connection_generation?: number | null
          connection_id?: string | null
          consent?: Json
          consumed_at?: string | null
          created_at?: string
          expires_at?: string
          organization_id?: string
          state_hash?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "mailbox_oauth_states_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "mailbox_oauth_states_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "mailbox_oauth_states_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      mobile_write_commits: {
        Row: {
          command: string
          committed_by: string | null
          completed_at: string | null
          created_at: string
          id: string
          organization_id: string
          receipt: Json | null
          request_id: string
        }
        Insert: {
          command: string
          committed_by?: string | null
          completed_at?: string | null
          created_at?: string
          id?: string
          organization_id: string
          receipt?: Json | null
          request_id: string
        }
        Update: {
          command?: string
          committed_by?: string | null
          completed_at?: string | null
          created_at?: string
          id?: string
          organization_id?: string
          receipt?: Json | null
          request_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "mobile_write_commits_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      notifications: {
        Row: {
          collapse_key: string | null
          context: string | null
          created_at: string
          href: string
          id: string
          kind: string
          organization_id: string
          read_at: string | null
          title: string
          user_id: string
        }
        Insert: {
          collapse_key?: string | null
          context?: string | null
          created_at?: string
          href: string
          id?: string
          kind: string
          organization_id: string
          read_at?: string | null
          title: string
          user_id: string
        }
        Update: {
          collapse_key?: string | null
          context?: string | null
          created_at?: string
          href?: string
          id?: string
          kind?: string
          organization_id?: string
          read_at?: string | null
          title?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "notifications_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "notifications_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      org_item_aliases: {
        Row: {
          alias: string
          canonical_item_id: string
          created_at: string
          created_by: string | null
          id: string
          organization_id: string
          source: string
        }
        Insert: {
          alias: string
          canonical_item_id: string
          created_at?: string
          created_by?: string | null
          id?: string
          organization_id: string
          source?: string
        }
        Update: {
          alias?: string
          canonical_item_id?: string
          created_at?: string
          created_by?: string | null
          id?: string
          organization_id?: string
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "org_item_aliases_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "org_item_aliases_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "org_item_aliases_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      org_settings: {
        Row: {
          key: string
          organization_id: string
          updated_at: string
          updated_by: string | null
          value: Json
        }
        Insert: {
          key: string
          organization_id: string
          updated_at?: string
          updated_by?: string | null
          value: Json
        }
        Update: {
          key?: string
          organization_id?: string
          updated_at?: string
          updated_by?: string | null
          value?: Json
        }
        Relationships: [
          {
            foreignKeyName: "org_settings_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "org_settings_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      organizations: {
        Row: {
          address: string | null
          ai_auto_approve_threshold: number
          ai_calls_monthly_cap: number
          ai_credit_paid_extra_cameras: number | null
          ai_credit_paid_invoice_id: string | null
          ai_credit_paid_period_end: string | null
          ai_credit_paid_period_start: string | null
          ai_credit_paid_plan: string | null
          ai_credit_paid_subscription_id: string | null
          ai_included_micros: number
          ai_model_tier: string
          billing_status: string
          capacity: number | null
          city: string | null
          created_at: string
          created_by: string | null
          daily_volume: number | null
          deleted_at: string | null
          deleted_by: string | null
          has_payment_method: boolean
          hub_location_id: string | null
          id: string
          included_locations: number
          monitoring_paused: boolean
          name: string
          notify_camera_offline: boolean
          notify_daily_summary: boolean
          notify_low_stock: boolean
          notify_review_queue: boolean
          onboarded_at: string | null
          onboarding_status: Database["public"]["Enums"]["onboarding_status_t"]
          operation_unit: string | null
          paid_camera_count: number
          plan: string
          size_metric: string | null
          slug: string | null
          state: string | null
          stripe_customer_id: string | null
          tax_id: string | null
          trial_ends_at: string
          trial_started_at: string
          updated_at: string
          vendor_universe_status: Database["public"]["Enums"]["vendor_universe_status_t"]
          vertical: Database["public"]["Enums"]["vertical_t"]
          vertical_subtype: string | null
        }
        Insert: {
          address?: string | null
          ai_auto_approve_threshold?: number
          ai_calls_monthly_cap?: number
          ai_credit_paid_extra_cameras?: number | null
          ai_credit_paid_invoice_id?: string | null
          ai_credit_paid_period_end?: string | null
          ai_credit_paid_period_start?: string | null
          ai_credit_paid_plan?: string | null
          ai_credit_paid_subscription_id?: string | null
          ai_included_micros?: number
          ai_model_tier?: string
          billing_status?: string
          capacity?: number | null
          city?: string | null
          created_at?: string
          created_by?: string | null
          daily_volume?: number | null
          deleted_at?: string | null
          deleted_by?: string | null
          has_payment_method?: boolean
          hub_location_id?: string | null
          id?: string
          included_locations?: number
          monitoring_paused?: boolean
          name: string
          notify_camera_offline?: boolean
          notify_daily_summary?: boolean
          notify_low_stock?: boolean
          notify_review_queue?: boolean
          onboarded_at?: string | null
          onboarding_status?: Database["public"]["Enums"]["onboarding_status_t"]
          operation_unit?: string | null
          paid_camera_count?: number
          plan?: string
          size_metric?: string | null
          slug?: string | null
          state?: string | null
          stripe_customer_id?: string | null
          tax_id?: string | null
          trial_ends_at?: string
          trial_started_at?: string
          updated_at?: string
          vendor_universe_status?: Database["public"]["Enums"]["vendor_universe_status_t"]
          vertical: Database["public"]["Enums"]["vertical_t"]
          vertical_subtype?: string | null
        }
        Update: {
          address?: string | null
          ai_auto_approve_threshold?: number
          ai_calls_monthly_cap?: number
          ai_credit_paid_extra_cameras?: number | null
          ai_credit_paid_invoice_id?: string | null
          ai_credit_paid_period_end?: string | null
          ai_credit_paid_period_start?: string | null
          ai_credit_paid_plan?: string | null
          ai_credit_paid_subscription_id?: string | null
          ai_included_micros?: number
          ai_model_tier?: string
          billing_status?: string
          capacity?: number | null
          city?: string | null
          created_at?: string
          created_by?: string | null
          daily_volume?: number | null
          deleted_at?: string | null
          deleted_by?: string | null
          has_payment_method?: boolean
          hub_location_id?: string | null
          id?: string
          included_locations?: number
          monitoring_paused?: boolean
          name?: string
          notify_camera_offline?: boolean
          notify_daily_summary?: boolean
          notify_low_stock?: boolean
          notify_review_queue?: boolean
          onboarded_at?: string | null
          onboarding_status?: Database["public"]["Enums"]["onboarding_status_t"]
          operation_unit?: string | null
          paid_camera_count?: number
          plan?: string
          size_metric?: string | null
          slug?: string | null
          state?: string | null
          stripe_customer_id?: string | null
          tax_id?: string | null
          trial_ends_at?: string
          trial_started_at?: string
          updated_at?: string
          vendor_universe_status?: Database["public"]["Enums"]["vendor_universe_status_t"]
          vertical?: Database["public"]["Enums"]["vertical_t"]
          vertical_subtype?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "organizations_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "organizations_deleted_by_fkey"
            columns: ["deleted_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "organizations_hub_location_id_fkey"
            columns: ["hub_location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
        ]
      }
      pos_oauth_states: {
        Row: {
          binding_hash: string | null
          browser_hash: string
          connection_generation: number | null
          connection_id: string | null
          consent: Json
          consumed_at: string | null
          created_at: string
          expires_at: string
          organization_id: string
          provider: string
          state_hash: string
          user_id: string
        }
        Insert: {
          binding_hash?: string | null
          browser_hash: string
          connection_generation?: number | null
          connection_id?: string | null
          consent: Json
          consumed_at?: string | null
          created_at?: string
          expires_at?: string
          organization_id: string
          provider: string
          state_hash: string
          user_id: string
        }
        Update: {
          binding_hash?: string | null
          browser_hash?: string
          connection_generation?: number | null
          connection_id?: string | null
          consent?: Json
          consumed_at?: string | null
          created_at?: string
          expires_at?: string
          organization_id?: string
          provider?: string
          state_hash?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "pos_oauth_states_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pos_oauth_states_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pos_oauth_states_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      pos_product_mappings: {
        Row: {
          catalog_id: string
          connection_id: string
          created_at: string
          denominator: number
          evidence: string
          from_unit: string
          inventory_item_id: string
          numerator: number
          organization_id: string
          to_unit: string
          variant_key: string
          verified_by: string
          version: string
        }
        Insert: {
          catalog_id: string
          connection_id: string
          created_at?: string
          denominator: number
          evidence: string
          from_unit: string
          inventory_item_id: string
          numerator: number
          organization_id: string
          to_unit: string
          variant_key: string
          verified_by: string
          version?: string
        }
        Update: {
          catalog_id?: string
          connection_id?: string
          created_at?: string
          denominator?: number
          evidence?: string
          from_unit?: string
          inventory_item_id?: string
          numerator?: number
          organization_id?: string
          to_unit?: string
          variant_key?: string
          verified_by?: string
          version?: string
        }
        Relationships: [
          {
            foreignKeyName: "pos_product_mappings_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pos_product_mappings_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pos_product_mappings_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pos_product_mappings_verified_by_fkey"
            columns: ["verified_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      pos_shadow_observations: {
        Row: {
          connection_id: string
          fact_hash: string | null
          id: string
          ingested_at: string
          object_id: string
          object_kind: string
          organization_id: string
          provider: string
          revision_id: string
          snapshot: Json
          source_receipt_id: string
        }
        Insert: {
          connection_id: string
          fact_hash?: string | null
          id?: string
          ingested_at?: string
          object_id: string
          object_kind: string
          organization_id: string
          provider: string
          revision_id: string
          snapshot: Json
          source_receipt_id: string
        }
        Update: {
          connection_id?: string
          fact_hash?: string | null
          id?: string
          ingested_at?: string
          object_id?: string
          object_kind?: string
          organization_id?: string
          provider?: string
          revision_id?: string
          snapshot?: Json
          source_receipt_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "pos_shadow_observations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      price_watches: {
        Row: {
          canonical_item_id: string | null
          created_at: string
          id: string
          inventory_item_id: string | null
          last_attempt_at: string | null
          last_check_cost_micros: number | null
          last_failure_reason: string | null
          last_success_at: string | null
          organization_id: string
          updated_at: string
          vendor_id: string
          watching: boolean
        }
        Insert: {
          canonical_item_id?: string | null
          created_at?: string
          id?: string
          inventory_item_id?: string | null
          last_attempt_at?: string | null
          last_check_cost_micros?: number | null
          last_failure_reason?: string | null
          last_success_at?: string | null
          organization_id: string
          updated_at?: string
          vendor_id: string
          watching?: boolean
        }
        Update: {
          canonical_item_id?: string | null
          created_at?: string
          id?: string
          inventory_item_id?: string | null
          last_attempt_at?: string | null
          last_check_cost_micros?: number | null
          last_failure_reason?: string | null
          last_success_at?: string | null
          organization_id?: string
          updated_at?: string
          vendor_id?: string
          watching?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "price_watches_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "price_watches_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "price_watches_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "price_watches_vendor_id_fkey"
            columns: ["vendor_id"]
            isOneToOne: false
            referencedRelation: "vendors"
            referencedColumns: ["id"]
          },
        ]
      }
      procurement_cohort_opt_ins: {
        Row: {
          opted_in: boolean
          organization_id: string
          policy_version: string
          revision: number
          updated_at: string
          updated_by: string | null
        }
        Insert: {
          opted_in?: boolean
          organization_id: string
          policy_version: string
          revision: number
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          opted_in?: boolean
          organization_id?: string
          policy_version?: string
          revision?: number
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "procurement_cohort_opt_ins_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: true
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "procurement_cohort_opt_ins_updated_by_fkey"
            columns: ["updated_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      purchase_evidence: {
        Row: {
          business_date: string
          claim_id: string
          created_by: string
          cross_org: boolean
          document_id: string
          document_type: string
          id: string
          ingested_at: string
          invoice_id: string | null
          model_training: boolean
          organization_id: string
          own_analytics: boolean
          own_personalization: boolean
          source_occurred_at: string | null
          transform_version: string
        }
        Insert: {
          business_date: string
          claim_id: string
          created_by: string
          cross_org?: boolean
          document_id: string
          document_type: string
          id?: string
          ingested_at?: string
          invoice_id?: string | null
          model_training?: boolean
          organization_id: string
          own_analytics: boolean
          own_personalization: boolean
          source_occurred_at?: string | null
          transform_version: string
        }
        Update: {
          business_date?: string
          claim_id?: string
          created_by?: string
          cross_org?: boolean
          document_id?: string
          document_type?: string
          id?: string
          ingested_at?: string
          invoice_id?: string | null
          model_training?: boolean
          organization_id?: string
          own_analytics?: boolean
          own_personalization?: boolean
          source_occurred_at?: string | null
          transform_version?: string
        }
        Relationships: [
          {
            foreignKeyName: "purchase_evidence_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "purchase_evidence_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "purchase_evidence_organization_id_claim_id_fkey"
            columns: ["organization_id", "claim_id"]
            isOneToOne: false
            referencedRelation: "purchase_source_claims"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "purchase_evidence_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      purchase_history_batches: {
        Row: {
          batch_size: number
          id: string
          organization_id: string
          processed_at: string
          receipt: Json
          run_id: string
        }
        Insert: {
          batch_size: number
          id: string
          organization_id: string
          processed_at?: string
          receipt: Json
          run_id: string
        }
        Update: {
          batch_size?: number
          id?: string
          organization_id?: string
          processed_at?: string
          receipt?: Json
          run_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "purchase_history_batches_organization_id_run_id_fkey"
            columns: ["organization_id", "run_id"]
            isOneToOne: false
            referencedRelation: "purchase_history_runs"
            referencedColumns: ["organization_id", "id"]
          },
        ]
      }
      purchase_history_entries: {
        Row: {
          fingerprint: string
          organization_id: string
          processed_at: string | null
          result: Json | null
          run_id: string
          snapshot: Json
          source_key: string
        }
        Insert: {
          fingerprint: string
          organization_id: string
          processed_at?: string | null
          result?: Json | null
          run_id: string
          snapshot: Json
          source_key: string
        }
        Update: {
          fingerprint?: string
          organization_id?: string
          processed_at?: string | null
          result?: Json | null
          run_id?: string
          snapshot?: Json
          source_key?: string
        }
        Relationships: [
          {
            foreignKeyName: "purchase_history_entries_organization_id_run_id_fkey"
            columns: ["organization_id", "run_id"]
            isOneToOne: false
            referencedRelation: "purchase_history_runs"
            referencedColumns: ["organization_id", "id"]
          },
        ]
      }
      purchase_history_runs: {
        Row: {
          id: string
          organization_id: string
          receipt: Json
          started_at: string
          started_by: string
          version: string
        }
        Insert: {
          id: string
          organization_id: string
          receipt: Json
          started_at?: string
          started_by: string
          version?: string
        }
        Update: {
          id?: string
          organization_id?: string
          receipt?: Json
          started_at?: string
          started_by?: string
          version?: string
        }
        Relationships: [
          {
            foreignKeyName: "purchase_history_runs_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "purchase_history_runs_started_by_fkey"
            columns: ["started_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      purchase_projection_outbox: {
        Row: {
          claim_id: string
          created_at: string
          event_type: string
          id: string
          organization_id: string
          projected_at: string | null
          receipt: Json
          version: number
        }
        Insert: {
          claim_id: string
          created_at?: string
          event_type?: string
          id?: string
          organization_id: string
          projected_at?: string | null
          receipt: Json
          version?: number
        }
        Update: {
          claim_id?: string
          created_at?: string
          event_type?: string
          id?: string
          organization_id?: string
          projected_at?: string | null
          receipt?: Json
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "purchase_projection_outbox_organization_id_claim_id_fkey"
            columns: ["organization_id", "claim_id"]
            isOneToOne: true
            referencedRelation: "purchase_source_claims"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "purchase_projection_outbox_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      purchase_source_claims: {
        Row: {
          created_at: string
          economic_object_id: string
          id: string
          match_identity: Json | null
          organization_id: string
          payload_hash: string
          provider: string
          receipt: Json
          revision: string
          source_connection_id: string | null
        }
        Insert: {
          created_at?: string
          economic_object_id: string
          id?: string
          match_identity?: Json | null
          organization_id: string
          payload_hash: string
          provider: string
          receipt: Json
          revision: string
          source_connection_id?: string | null
        }
        Update: {
          created_at?: string
          economic_object_id?: string
          id?: string
          match_identity?: Json | null
          organization_id?: string
          payload_hash?: string
          provider?: string
          receipt?: Json
          revision?: string
          source_connection_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "purchase_source_claims_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      recommendations: {
        Row: {
          accepted_at: string | null
          approved_at: string | null
          approved_by: string | null
          cancelled_at: string | null
          cancelled_reason: string | null
          canonical_item_id: string | null
          consolidation_impact: Json | null
          created_at: string
          current_unit_price: number | null
          current_vendor_id: string | null
          days_until_stockout: number | null
          dismissed_at: string | null
          est_annual_savings: number | null
          expected_qty: number | null
          id: string
          inventory_item_id: string
          invoice_id: string | null
          kind: Database["public"]["Enums"]["recommendation_kind_t"]
          last_verified_at: string
          organization_id: string
          price_context: Json | null
          price_source_id: string | null
          purchased_at: string | null
          received_at: string | null
          received_by: string | null
          received_qty: number | null
          reconcile_status: Database["public"]["Enums"]["reconcile_status_t"]
          recreated_from_id: string | null
          selected_product: Json | null
          shipping_impact: Json | null
          snoozed_until: string | null
          source_url: string | null
          status: Database["public"]["Enums"]["recommendation_status_t"]
          substitute_tier: string | null
          suggested_landed_cost: number
          suggested_shipping: number
          suggested_taxes_fees: number
          suggested_unit_price: number
          suggested_vendor_id: string
          updated_at: string
          urgency_level: Database["public"]["Enums"]["urgency_level_t"]
          verdict: string
          verdict_computed_at: string | null
          verdict_reason: string | null
          why: string
        }
        Insert: {
          accepted_at?: string | null
          approved_at?: string | null
          approved_by?: string | null
          cancelled_at?: string | null
          cancelled_reason?: string | null
          canonical_item_id?: string | null
          consolidation_impact?: Json | null
          created_at?: string
          current_unit_price?: number | null
          current_vendor_id?: string | null
          days_until_stockout?: number | null
          dismissed_at?: string | null
          est_annual_savings?: number | null
          expected_qty?: number | null
          id?: string
          inventory_item_id: string
          invoice_id?: string | null
          kind: Database["public"]["Enums"]["recommendation_kind_t"]
          last_verified_at?: string
          organization_id: string
          price_context?: Json | null
          price_source_id?: string | null
          purchased_at?: string | null
          received_at?: string | null
          received_by?: string | null
          received_qty?: number | null
          reconcile_status?: Database["public"]["Enums"]["reconcile_status_t"]
          recreated_from_id?: string | null
          selected_product?: Json | null
          shipping_impact?: Json | null
          snoozed_until?: string | null
          source_url?: string | null
          status?: Database["public"]["Enums"]["recommendation_status_t"]
          substitute_tier?: string | null
          suggested_landed_cost: number
          suggested_shipping?: number
          suggested_taxes_fees?: number
          suggested_unit_price: number
          suggested_vendor_id: string
          updated_at?: string
          urgency_level?: Database["public"]["Enums"]["urgency_level_t"]
          verdict?: string
          verdict_computed_at?: string | null
          verdict_reason?: string | null
          why: string
        }
        Update: {
          accepted_at?: string | null
          approved_at?: string | null
          approved_by?: string | null
          cancelled_at?: string | null
          cancelled_reason?: string | null
          canonical_item_id?: string | null
          consolidation_impact?: Json | null
          created_at?: string
          current_unit_price?: number | null
          current_vendor_id?: string | null
          days_until_stockout?: number | null
          dismissed_at?: string | null
          est_annual_savings?: number | null
          expected_qty?: number | null
          id?: string
          inventory_item_id?: string
          invoice_id?: string | null
          kind?: Database["public"]["Enums"]["recommendation_kind_t"]
          last_verified_at?: string
          organization_id?: string
          price_context?: Json | null
          price_source_id?: string | null
          purchased_at?: string | null
          received_at?: string | null
          received_by?: string | null
          received_qty?: number | null
          reconcile_status?: Database["public"]["Enums"]["reconcile_status_t"]
          recreated_from_id?: string | null
          selected_product?: Json | null
          shipping_impact?: Json | null
          snoozed_until?: string | null
          source_url?: string | null
          status?: Database["public"]["Enums"]["recommendation_status_t"]
          substitute_tier?: string | null
          suggested_landed_cost?: number
          suggested_shipping?: number
          suggested_taxes_fees?: number
          suggested_unit_price?: number
          suggested_vendor_id?: string
          updated_at?: string
          urgency_level?: Database["public"]["Enums"]["urgency_level_t"]
          verdict?: string
          verdict_computed_at?: string | null
          verdict_reason?: string | null
          why?: string
        }
        Relationships: [
          {
            foreignKeyName: "recommendations_approved_by_fkey"
            columns: ["approved_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_current_vendor_id_fkey"
            columns: ["current_vendor_id"]
            isOneToOne: false
            referencedRelation: "vendors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_price_source_id_fkey"
            columns: ["price_source_id"]
            isOneToOne: false
            referencedRelation: "vendor_prices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_received_by_fkey"
            columns: ["received_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_recreated_from_id_fkey"
            columns: ["recreated_from_id"]
            isOneToOne: false
            referencedRelation: "recommendations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recommendations_suggested_vendor_id_fkey"
            columns: ["suggested_vendor_id"]
            isOneToOne: false
            referencedRelation: "vendors"
            referencedColumns: ["id"]
          },
        ]
      }
      reorder_threshold_proposals: {
        Row: {
          basis: Json
          decided_at: string | null
          decided_by: string | null
          final_value: number | null
          id: string
          inventory_item_id: string
          organization_id: string
          proposed_at: string
          status: Database["public"]["Enums"]["reorder_threshold_status_t"]
          suggested_value: number
        }
        Insert: {
          basis: Json
          decided_at?: string | null
          decided_by?: string | null
          final_value?: number | null
          id?: string
          inventory_item_id: string
          organization_id: string
          proposed_at?: string
          status?: Database["public"]["Enums"]["reorder_threshold_status_t"]
          suggested_value: number
        }
        Update: {
          basis?: Json
          decided_at?: string | null
          decided_by?: string | null
          final_value?: number | null
          id?: string
          inventory_item_id?: string
          organization_id?: string
          proposed_at?: string
          status?: Database["public"]["Enums"]["reorder_threshold_status_t"]
          suggested_value?: number
        }
        Relationships: [
          {
            foreignKeyName: "reorder_threshold_proposals_decided_by_fkey"
            columns: ["decided_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "reorder_threshold_proposals_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "reorder_threshold_proposals_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      repeat_purchase_preferences: {
        Row: {
          organization_id: string
          preference: string
          product_id: string
          updated_at: string
          user_id: string
        }
        Insert: {
          organization_id: string
          preference: string
          product_id: string
          updated_at?: string
          user_id: string
        }
        Update: {
          organization_id?: string
          preference?: string
          product_id?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "repeat_purchase_preferences_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "repeat_purchase_preferences_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "repeat_purchase_preferences_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      retailer_connections: {
        Row: {
          connected_by: string | null
          created_at: string
          external_ref: string | null
          id: string
          last_verified_at: string | null
          organization_id: string
          provider: string
          retailer: string
          status: string
          updated_at: string
        }
        Insert: {
          connected_by?: string | null
          created_at?: string
          external_ref?: string | null
          id?: string
          last_verified_at?: string | null
          organization_id: string
          provider: string
          retailer: string
          status?: string
          updated_at?: string
        }
        Update: {
          connected_by?: string | null
          created_at?: string
          external_ref?: string | null
          id?: string
          last_verified_at?: string | null
          organization_id?: string
          provider?: string
          retailer?: string
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "retailer_connections_connected_by_fkey"
            columns: ["connected_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "retailer_connections_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      retailer_order_lines: {
        Row: {
          carrier: string | null
          created_at: string
          estimated_delivery: string | null
          id: string
          inventory_item_id: string
          line_position: number
          pack_size: number
          product_url: string
          quantity: number
          recommendation_id: string | null
          retailer_order_id: string
          retailer_product_id: string | null
          selected_product: Json | null
          tracking_number: string | null
          tracking_status: string | null
          unit_price_cents: number
          vendor_id: string | null
        }
        Insert: {
          carrier?: string | null
          created_at?: string
          estimated_delivery?: string | null
          id?: string
          inventory_item_id: string
          line_position?: number
          pack_size?: number
          product_url: string
          quantity: number
          recommendation_id?: string | null
          retailer_order_id: string
          retailer_product_id?: string | null
          selected_product?: Json | null
          tracking_number?: string | null
          tracking_status?: string | null
          unit_price_cents: number
          vendor_id?: string | null
        }
        Update: {
          carrier?: string | null
          created_at?: string
          estimated_delivery?: string | null
          id?: string
          inventory_item_id?: string
          line_position?: number
          pack_size?: number
          product_url?: string
          quantity?: number
          recommendation_id?: string | null
          retailer_order_id?: string
          retailer_product_id?: string | null
          selected_product?: Json | null
          tracking_number?: string | null
          tracking_status?: string | null
          unit_price_cents?: number
          vendor_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "retailer_order_lines_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "retailer_order_lines_recommendation_id_fkey"
            columns: ["recommendation_id"]
            isOneToOne: false
            referencedRelation: "recommendations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "retailer_order_lines_retailer_order_id_fkey"
            columns: ["retailer_order_id"]
            isOneToOne: false
            referencedRelation: "retailer_orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "retailer_order_lines_vendor_id_fkey"
            columns: ["vendor_id"]
            isOneToOne: false
            referencedRelation: "vendors"
            referencedColumns: ["id"]
          },
        ]
      }
      retailer_orders: {
        Row: {
          error: Json | null
          id: string
          idempotency_key: string
          max_price_cents: number
          organization_id: string
          placed_at: string
          placed_by: string | null
          provider: string
          provider_order_id: string | null
          retailer: string
          ship_to: Json
          shipping_cents: number | null
          status: Database["public"]["Enums"]["retailer_order_status_t"]
          subtotal_cents: number | null
          tax_cents: number | null
          total_cents: number | null
          updated_at: string
        }
        Insert: {
          error?: Json | null
          id?: string
          idempotency_key: string
          max_price_cents: number
          organization_id: string
          placed_at?: string
          placed_by?: string | null
          provider: string
          provider_order_id?: string | null
          retailer: string
          ship_to: Json
          shipping_cents?: number | null
          status?: Database["public"]["Enums"]["retailer_order_status_t"]
          subtotal_cents?: number | null
          tax_cents?: number | null
          total_cents?: number | null
          updated_at?: string
        }
        Update: {
          error?: Json | null
          id?: string
          idempotency_key?: string
          max_price_cents?: number
          organization_id?: string
          placed_at?: string
          placed_by?: string | null
          provider?: string
          provider_order_id?: string | null
          retailer?: string
          ship_to?: Json
          shipping_cents?: number | null
          status?: Database["public"]["Enums"]["retailer_order_status_t"]
          subtotal_cents?: number | null
          tax_cents?: number | null
          total_cents?: number | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "retailer_orders_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "retailer_orders_placed_by_fkey"
            columns: ["placed_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      role_capabilities: {
        Row: {
          capability: string
          granted: boolean
          role: Database["public"]["Enums"]["user_role_t"]
        }
        Insert: {
          capability: string
          granted?: boolean
          role: Database["public"]["Enums"]["user_role_t"]
        }
        Update: {
          capability?: string
          granted?: boolean
          role?: Database["public"]["Enums"]["user_role_t"]
        }
        Relationships: []
      }
      rooms: {
        Row: {
          created_at: string
          id: string
          location_id: string
          name: string
          organization_id: string
          qr_enabled: boolean
          qr_token: string | null
          sort_order: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          id?: string
          location_id: string
          name: string
          organization_id: string
          qr_enabled?: boolean
          qr_token?: string | null
          sort_order?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          location_id?: string
          name?: string
          organization_id?: string
          qr_enabled?: boolean
          qr_token?: string | null
          sort_order?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "locations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "rooms_location_id_fkey"
            columns: ["location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
        ]
      }
      savings_snapshots: {
        Row: {
          captured_on: string
          created_at: string
          id: string
          organization_id: string
          rec_count: number
          total_available_savings: number
        }
        Insert: {
          captured_on?: string
          created_at?: string
          id?: string
          organization_id: string
          rec_count?: number
          total_available_savings?: number
        }
        Update: {
          captured_on?: string
          created_at?: string
          id?: string
          organization_id?: string
          rec_count?: number
          total_available_savings?: number
        }
        Relationships: [
          {
            foreignKeyName: "savings_snapshots_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      scan_commits: {
        Row: {
          committed_by: string | null
          created_at: string
          id: string
          line_count: number
          organization_id: string
          receipt: Json
          request_id: string
          room_id: string
        }
        Insert: {
          committed_by?: string | null
          created_at?: string
          id?: string
          line_count: number
          organization_id: string
          receipt: Json
          request_id: string
          room_id: string
        }
        Update: {
          committed_by?: string | null
          created_at?: string
          id?: string
          line_count?: number
          organization_id?: string
          receipt?: Json
          request_id?: string
          room_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "scan_commits_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "scan_commits_room_id_fkey"
            columns: ["room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
        ]
      }
      scan_uploads: {
        Row: {
          byte_size: number | null
          created_at: string
          id: string
          mime: string | null
          organization_id: string
          source: string | null
          storage_bucket: string
          storage_key: string
          uploaded_by: string | null
        }
        Insert: {
          byte_size?: number | null
          created_at?: string
          id?: string
          mime?: string | null
          organization_id: string
          source?: string | null
          storage_bucket?: string
          storage_key: string
          uploaded_by?: string | null
        }
        Update: {
          byte_size?: number | null
          created_at?: string
          id?: string
          mime?: string | null
          organization_id?: string
          source?: string | null
          storage_bucket?: string
          storage_key?: string
          uploaded_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "scan_uploads_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      source_connections: {
        Row: {
          account_key: string
          checkpoint: Json
          checkpoint_version: number
          consent: Json
          created_at: string
          generation: number
          id: string
          last_error_code: string | null
          last_success_at: string | null
          lease_token: string | null
          lease_until: string | null
          next_poll_at: string | null
          operator_id: string
          organization_id: string
          own_analytics: boolean
          own_personalization: boolean
          poll_attempts: number
          provider: string
          purpose: string
          source_effective_at: string | null
          status: string
          updated_at: string
        }
        Insert: {
          account_key: string
          checkpoint?: Json
          checkpoint_version?: number
          consent: Json
          created_at?: string
          generation?: number
          id?: string
          last_error_code?: string | null
          last_success_at?: string | null
          lease_token?: string | null
          lease_until?: string | null
          next_poll_at?: string | null
          operator_id: string
          organization_id: string
          own_analytics: boolean
          own_personalization?: boolean
          poll_attempts?: number
          provider: string
          purpose: string
          source_effective_at?: string | null
          status: string
          updated_at?: string
        }
        Update: {
          account_key?: string
          checkpoint?: Json
          checkpoint_version?: number
          consent?: Json
          created_at?: string
          generation?: number
          id?: string
          last_error_code?: string | null
          last_success_at?: string | null
          lease_token?: string | null
          lease_until?: string | null
          next_poll_at?: string | null
          operator_id?: string
          organization_id?: string
          own_analytics?: boolean
          own_personalization?: boolean
          poll_attempts?: number
          provider?: string
          purpose?: string
          source_effective_at?: string | null
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "source_connections_operator_id_fkey"
            columns: ["operator_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "source_connections_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      source_credentials: {
        Row: {
          connection_id: string
          envelope: Json
          updated_at: string
          version: number
        }
        Insert: {
          connection_id: string
          envelope: Json
          updated_at?: string
          version?: number
        }
        Update: {
          connection_id?: string
          envelope?: Json
          updated_at?: string
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "source_credentials_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: true
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
        ]
      }
      source_deliveries: {
        Row: {
          connection_id: string
          delivery_id: string
          intake_id: string
          received_at: string
        }
        Insert: {
          connection_id: string
          delivery_id: string
          intake_id: string
          received_at?: string
        }
        Update: {
          connection_id?: string
          delivery_id?: string
          intake_id?: string
          received_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "source_deliveries_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "source_deliveries_intake_id_connection_id_fkey"
            columns: ["intake_id", "connection_id"]
            isOneToOne: false
            referencedRelation: "source_intake"
            referencedColumns: ["id", "connection_id"]
          },
        ]
      }
      source_document_parts: {
        Row: {
          connection_id: string
          created_at: string
          evidence_kind: string | null
          id: string
          mime: string
          object_id: string
          organization_id: string
          retained_hash: string | null
          review_id: string | null
          source_hash: string
          source_path: string
          source_received_at: string | null
          source_revision: string | null
        }
        Insert: {
          connection_id: string
          created_at?: string
          evidence_kind?: string | null
          id?: string
          mime: string
          object_id: string
          organization_id: string
          retained_hash?: string | null
          review_id?: string | null
          source_hash: string
          source_path: string
          source_received_at?: string | null
          source_revision?: string | null
        }
        Update: {
          connection_id?: string
          created_at?: string
          evidence_kind?: string | null
          id?: string
          mime?: string
          object_id?: string
          organization_id?: string
          retained_hash?: string | null
          review_id?: string | null
          source_hash?: string
          source_path?: string
          source_received_at?: string | null
          source_revision?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "source_document_parts_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "source_document_parts_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "source_document_parts_review_id_fkey"
            columns: ["review_id"]
            isOneToOne: true
            referencedRelation: "invoice_capture_reviews"
            referencedColumns: ["id"]
          },
        ]
      }
      source_extraction_calls: {
        Row: {
          actual_micros: number | null
          attempt: number
          created_at: string
          model: string
          part_id: string
          reserved_micros: number
          response: Json | null
          response_hash: string | null
          settled_at: string | null
          token: string
        }
        Insert: {
          actual_micros?: number | null
          attempt: number
          created_at?: string
          model: string
          part_id: string
          reserved_micros: number
          response?: Json | null
          response_hash?: string | null
          settled_at?: string | null
          token?: string
        }
        Update: {
          actual_micros?: number | null
          attempt?: number
          created_at?: string
          model?: string
          part_id?: string
          reserved_micros?: number
          response?: Json | null
          response_hash?: string | null
          settled_at?: string | null
          token?: string
        }
        Relationships: [
          {
            foreignKeyName: "source_extraction_calls_part_id_fkey"
            columns: ["part_id"]
            isOneToOne: false
            referencedRelation: "source_document_parts"
            referencedColumns: ["id"]
          },
        ]
      }
      source_intake: {
        Row: {
          attempts: number
          completed_at: string | null
          connection_id: string
          effective_at: string | null
          id: string
          last_error_code: string | null
          lease_token: string | null
          lease_until: string | null
          object_id: string
          organization_id: string
          payload: Json
          payload_hash: string
          processing_finished_at: string | null
          receipt: Json | null
          received_at: string
          retry_at: string
          review_document: Json | null
          review_started_at: string | null
          revision: string
          state: string
        }
        Insert: {
          attempts?: number
          completed_at?: string | null
          connection_id: string
          effective_at?: string | null
          id?: string
          last_error_code?: string | null
          lease_token?: string | null
          lease_until?: string | null
          object_id: string
          organization_id: string
          payload: Json
          payload_hash: string
          processing_finished_at?: string | null
          receipt?: Json | null
          received_at?: string
          retry_at?: string
          review_document?: Json | null
          review_started_at?: string | null
          revision: string
          state?: string
        }
        Update: {
          attempts?: number
          completed_at?: string | null
          connection_id?: string
          effective_at?: string | null
          id?: string
          last_error_code?: string | null
          lease_token?: string | null
          lease_until?: string | null
          object_id?: string
          organization_id?: string
          payload?: Json
          payload_hash?: string
          processing_finished_at?: string | null
          receipt?: Json | null
          received_at?: string
          retry_at?: string
          review_document?: Json | null
          review_started_at?: string | null
          revision?: string
          state?: string
        }
        Relationships: [
          {
            foreignKeyName: "source_intake_connection_id_organization_id_fkey"
            columns: ["connection_id", "organization_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id", "organization_id"]
          },
        ]
      }
      spend_events: {
        Row: {
          adjustments: Json | null
          amount: number | null
          amount_basis: string | null
          amount_minor: number | null
          business_date: string | null
          buyer_user_id: string | null
          canonical_item_id: string | null
          category: string | null
          claim_id: string | null
          created_at: string
          created_by: string | null
          currency: string | null
          currency_exponent: number | null
          evidence_version: string | null
          exact_quantity: string | null
          id: string
          inventory_item_id: string | null
          item_name: string | null
          measure_kind: string | null
          merchandise_minor: number | null
          occurred_at: string
          organization_id: string
          original_event_id: string | null
          quantity: number | null
          recommendation_id: string | null
          source: string
          source_line_id: string | null
          source_occurred_at: string | null
          tracking_unit: string | null
          unit_price: number | null
          vendor_name: string | null
          verification_state: string
        }
        Insert: {
          adjustments?: Json | null
          amount?: number | null
          amount_basis?: string | null
          amount_minor?: number | null
          business_date?: string | null
          buyer_user_id?: string | null
          canonical_item_id?: string | null
          category?: string | null
          claim_id?: string | null
          created_at?: string
          created_by?: string | null
          currency?: string | null
          currency_exponent?: number | null
          evidence_version?: string | null
          exact_quantity?: string | null
          id?: string
          inventory_item_id?: string | null
          item_name?: string | null
          measure_kind?: string | null
          merchandise_minor?: number | null
          occurred_at?: string
          organization_id: string
          original_event_id?: string | null
          quantity?: number | null
          recommendation_id?: string | null
          source: string
          source_line_id?: string | null
          source_occurred_at?: string | null
          tracking_unit?: string | null
          unit_price?: number | null
          vendor_name?: string | null
          verification_state?: string
        }
        Update: {
          adjustments?: Json | null
          amount?: number | null
          amount_basis?: string | null
          amount_minor?: number | null
          business_date?: string | null
          buyer_user_id?: string | null
          canonical_item_id?: string | null
          category?: string | null
          claim_id?: string | null
          created_at?: string
          created_by?: string | null
          currency?: string | null
          currency_exponent?: number | null
          evidence_version?: string | null
          exact_quantity?: string | null
          id?: string
          inventory_item_id?: string | null
          item_name?: string | null
          measure_kind?: string | null
          merchandise_minor?: number | null
          occurred_at?: string
          organization_id?: string
          original_event_id?: string | null
          quantity?: number | null
          recommendation_id?: string | null
          source?: string
          source_line_id?: string | null
          source_occurred_at?: string | null
          tracking_unit?: string | null
          unit_price?: number | null
          vendor_name?: string | null
          verification_state?: string
        }
        Relationships: [
          {
            foreignKeyName: "spend_events_buyer_user_id_fkey"
            columns: ["buyer_user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_claim_fk"
            columns: ["organization_id", "claim_id"]
            isOneToOne: false
            referencedRelation: "purchase_source_claims"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_events_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_original_event_id_fkey"
            columns: ["original_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_original_event_id_fkey"
            columns: ["original_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_original_org_fk"
            columns: ["organization_id", "original_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_events_original_org_fk"
            columns: ["organization_id", "original_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_events_recommendation_id_fkey"
            columns: ["recommendation_id"]
            isOneToOne: false
            referencedRelation: "recommendations"
            referencedColumns: ["id"]
          },
        ]
      }
      spend_evidence_allocations: {
        Row: {
          allocation_basis: string
          amount_minor: number
          evidence_id: string
          evidence_line_id: string | null
          exact_quantity: string | null
          id: string
          inventory_change_id: string | null
          order_line_id: string | null
          organization_id: string
          related_event_id: string | null
          spend_event_id: string
        }
        Insert: {
          allocation_basis: string
          amount_minor: number
          evidence_id: string
          evidence_line_id?: string | null
          exact_quantity?: string | null
          id?: string
          inventory_change_id?: string | null
          order_line_id?: string | null
          organization_id: string
          related_event_id?: string | null
          spend_event_id: string
        }
        Update: {
          allocation_basis?: string
          amount_minor?: number
          evidence_id?: string
          evidence_line_id?: string | null
          exact_quantity?: string | null
          id?: string
          inventory_change_id?: string | null
          order_line_id?: string | null
          organization_id?: string
          related_event_id?: string | null
          spend_event_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "spend_allocations_related_org_fk"
            columns: ["organization_id", "related_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_allocations_related_org_fk"
            columns: ["organization_id", "related_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_inventory_change_id_fkey"
            columns: ["inventory_change_id"]
            isOneToOne: false
            referencedRelation: "inventory_changes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_order_line_id_fkey"
            columns: ["order_line_id"]
            isOneToOne: false
            referencedRelation: "retailer_order_lines"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_evidence_id_fkey"
            columns: ["organization_id", "evidence_id"]
            isOneToOne: false
            referencedRelation: "purchase_evidence"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_spend_event_id_fkey"
            columns: ["organization_id", "spend_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_spend_event_id_fkey"
            columns: ["organization_id", "spend_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["organization_id", "id"]
          },
        ]
      }
      stock_authorities: {
        Row: {
          anchor_at: string | null
          anchor_evidence: string | null
          anchor_quantity: number | null
          anchor_watermark: string | null
          connection_id: string
          inventory_item_id: string
          mapping_version: string
          mode: string
          organization_id: string
          product_id: string
          revision: number
          room_id: string
          state: string
          unit: string
          updated_at: string
          verified_by: string
        }
        Insert: {
          anchor_at?: string | null
          anchor_evidence?: string | null
          anchor_quantity?: number | null
          anchor_watermark?: string | null
          connection_id: string
          inventory_item_id: string
          mapping_version: string
          mode: string
          organization_id: string
          product_id: string
          revision?: number
          room_id: string
          state?: string
          unit: string
          updated_at?: string
          verified_by: string
        }
        Update: {
          anchor_at?: string | null
          anchor_evidence?: string | null
          anchor_quantity?: number | null
          anchor_watermark?: string | null
          connection_id?: string
          inventory_item_id?: string
          mapping_version?: string
          mode?: string
          organization_id?: string
          product_id?: string
          revision?: number
          room_id?: string
          state?: string
          unit?: string
          updated_at?: string
          verified_by?: string
        }
        Relationships: [
          {
            foreignKeyName: "stock_authorities_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: true
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_room_id_fkey"
            columns: ["room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_verified_by_fkey"
            columns: ["verified_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      stock_requests: {
        Row: {
          batch_id: string | null
          canonical_item_id: string | null
          created_at: string
          decided_at: string | null
          decided_by: string | null
          denial_reason: string | null
          display_name: string
          fulfilling_location_id: string | null
          id: string
          note: string | null
          organization_id: string
          quantity: number
          received_at: string | null
          received_by: string | null
          received_by_name: string | null
          received_quantity: number | null
          recipient_location_id: string | null
          recipient_user_id: string | null
          requested_by: string | null
          requested_by_name: string | null
          room_id: string
          sent_at: string | null
          sent_by: string | null
          status: Database["public"]["Enums"]["request_status_t"]
          transfer_id: string | null
          updated_at: string
        }
        Insert: {
          batch_id?: string | null
          canonical_item_id?: string | null
          created_at?: string
          decided_at?: string | null
          decided_by?: string | null
          denial_reason?: string | null
          display_name: string
          fulfilling_location_id?: string | null
          id?: string
          note?: string | null
          organization_id: string
          quantity: number
          received_at?: string | null
          received_by?: string | null
          received_by_name?: string | null
          received_quantity?: number | null
          recipient_location_id?: string | null
          recipient_user_id?: string | null
          requested_by?: string | null
          requested_by_name?: string | null
          room_id: string
          sent_at?: string | null
          sent_by?: string | null
          status?: Database["public"]["Enums"]["request_status_t"]
          transfer_id?: string | null
          updated_at?: string
        }
        Update: {
          batch_id?: string | null
          canonical_item_id?: string | null
          created_at?: string
          decided_at?: string | null
          decided_by?: string | null
          denial_reason?: string | null
          display_name?: string
          fulfilling_location_id?: string | null
          id?: string
          note?: string | null
          organization_id?: string
          quantity?: number
          received_at?: string | null
          received_by?: string | null
          received_by_name?: string | null
          received_quantity?: number | null
          recipient_location_id?: string | null
          recipient_user_id?: string | null
          requested_by?: string | null
          requested_by_name?: string | null
          room_id?: string
          sent_at?: string | null
          sent_by?: string | null
          status?: Database["public"]["Enums"]["request_status_t"]
          transfer_id?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "stock_requests_decided_by_fkey"
            columns: ["decided_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_fulfilled_by_transfer_id_fkey"
            columns: ["transfer_id"]
            isOneToOne: false
            referencedRelation: "transfers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_fulfilling_location_id_fkey"
            columns: ["fulfilling_location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_received_by_fkey"
            columns: ["received_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_recipient_location_id_fkey"
            columns: ["recipient_location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_recipient_user_id_fkey"
            columns: ["recipient_user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_requested_by_fkey"
            columns: ["requested_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_room_id_fkey"
            columns: ["room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_requests_sent_by_fkey"
            columns: ["sent_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      stripe_events: {
        Row: {
          id: string
          processed_at: string | null
          received_at: string
          type: string
        }
        Insert: {
          id: string
          processed_at?: string | null
          received_at?: string
          type: string
        }
        Update: {
          id?: string
          processed_at?: string | null
          received_at?: string
          type?: string
        }
        Relationships: []
      }
      subscriptions: {
        Row: {
          cancel_at_period_end: boolean
          created_at: string
          current_period_end: string | null
          current_period_start: string | null
          id: string
          organization_id: string
          status: string
          stripe_subscription_id: string
          updated_at: string
        }
        Insert: {
          cancel_at_period_end?: boolean
          created_at?: string
          current_period_end?: string | null
          current_period_start?: string | null
          id?: string
          organization_id: string
          status: string
          stripe_subscription_id: string
          updated_at?: string
        }
        Update: {
          cancel_at_period_end?: boolean
          created_at?: string
          current_period_end?: string | null
          current_period_start?: string | null
          id?: string
          organization_id?: string
          status?: string
          stripe_subscription_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscriptions_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      transfers: {
        Row: {
          canonical_item_id: string | null
          confidence: number | null
          created_at: string
          created_by: string | null
          display_name: string
          from_item_id: string | null
          from_room_id: string | null
          id: string
          notes: string | null
          organization_id: string
          quantity: number
          source: Database["public"]["Enums"]["transfer_source_t"]
          to_item_id: string | null
          to_room_id: string | null
        }
        Insert: {
          canonical_item_id?: string | null
          confidence?: number | null
          created_at?: string
          created_by?: string | null
          display_name: string
          from_item_id?: string | null
          from_room_id?: string | null
          id?: string
          notes?: string | null
          organization_id: string
          quantity: number
          source?: Database["public"]["Enums"]["transfer_source_t"]
          to_item_id?: string | null
          to_room_id?: string | null
        }
        Update: {
          canonical_item_id?: string | null
          confidence?: number | null
          created_at?: string
          created_by?: string | null
          display_name?: string
          from_item_id?: string | null
          from_room_id?: string | null
          id?: string
          notes?: string | null
          organization_id?: string
          quantity?: number
          source?: Database["public"]["Enums"]["transfer_source_t"]
          to_item_id?: string | null
          to_room_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "transfers_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_from_item_id_fkey"
            columns: ["from_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_from_room_id_fkey"
            columns: ["from_room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_to_item_id_fkey"
            columns: ["to_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_to_room_id_fkey"
            columns: ["to_room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
        ]
      }
      users: {
        Row: {
          created_at: string
          email: string
          home_location_id: string | null
          id: string
          name: string | null
          organization_id: string
          removed_at: string | null
          removed_by: string | null
          role: Database["public"]["Enums"]["user_role_t"]
        }
        Insert: {
          created_at?: string
          email: string
          home_location_id?: string | null
          id: string
          name?: string | null
          organization_id: string
          removed_at?: string | null
          removed_by?: string | null
          role?: Database["public"]["Enums"]["user_role_t"]
        }
        Update: {
          created_at?: string
          email?: string
          home_location_id?: string | null
          id?: string
          name?: string | null
          organization_id?: string
          removed_at?: string | null
          removed_by?: string | null
          role?: Database["public"]["Enums"]["user_role_t"]
        }
        Relationships: [
          {
            foreignKeyName: "users_home_location_id_fkey"
            columns: ["home_location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "users_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "users_removed_by_fkey"
            columns: ["removed_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      vendor_prices: {
        Row: {
          canonical_item_id: string | null
          comparison_evidence: Json | null
          created_at: string
          currency: string
          id: string
          image_url: string | null
          inventory_item_id: string | null
          is_current: boolean
          notes: string | null
          organization_id: string
          pack_size: number
          quoted_at: string
          shipping: number
          source: string | null
          unit_price: number
          vendor_id: string
        }
        Insert: {
          canonical_item_id?: string | null
          comparison_evidence?: Json | null
          created_at?: string
          currency?: string
          id?: string
          image_url?: string | null
          inventory_item_id?: string | null
          is_current?: boolean
          notes?: string | null
          organization_id: string
          pack_size?: number
          quoted_at?: string
          shipping?: number
          source?: string | null
          unit_price: number
          vendor_id: string
        }
        Update: {
          canonical_item_id?: string | null
          comparison_evidence?: Json | null
          created_at?: string
          currency?: string
          id?: string
          image_url?: string | null
          inventory_item_id?: string | null
          is_current?: boolean
          notes?: string | null
          organization_id?: string
          pack_size?: number
          quoted_at?: string
          shipping?: number
          source?: string | null
          unit_price?: number
          vendor_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "vendor_prices_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "vendor_prices_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "vendor_prices_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "vendor_prices_vendor_id_fkey"
            columns: ["vendor_id"]
            isOneToOne: false
            referencedRelation: "vendors"
            referencedColumns: ["id"]
          },
        ]
      }
      vendor_universe_config: {
        Row: {
          last_discovered_at: string | null
          locations: string[]
          org_type: string | null
          organization_id: string
          tax_status: string | null
          updated_at: string
          what_they_buy: string[]
        }
        Insert: {
          last_discovered_at?: string | null
          locations?: string[]
          org_type?: string | null
          organization_id: string
          tax_status?: string | null
          updated_at?: string
          what_they_buy?: string[]
        }
        Update: {
          last_discovered_at?: string | null
          locations?: string[]
          org_type?: string | null
          organization_id?: string
          tax_status?: string | null
          updated_at?: string
          what_they_buy?: string[]
        }
        Relationships: [
          {
            foreignKeyName: "vendor_universe_config_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: true
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      vendors: {
        Row: {
          contact_email: string | null
          created_at: string
          created_by: string | null
          default_lead_days: number
          discovered_via: string | null
          id: string
          in_universe: boolean
          is_default: boolean
          is_retailer: boolean | null
          last_refreshed_at: string | null
          name: string
          notes: string | null
          organization_id: string
          tier: number | null
          trust_score: number
          updated_at: string
          verify_before_ordering: boolean
          verify_seller: boolean
          website: string | null
        }
        Insert: {
          contact_email?: string | null
          created_at?: string
          created_by?: string | null
          default_lead_days?: number
          discovered_via?: string | null
          id?: string
          in_universe?: boolean
          is_default?: boolean
          is_retailer?: boolean | null
          last_refreshed_at?: string | null
          name: string
          notes?: string | null
          organization_id: string
          tier?: number | null
          trust_score?: number
          updated_at?: string
          verify_before_ordering?: boolean
          verify_seller?: boolean
          website?: string | null
        }
        Update: {
          contact_email?: string | null
          created_at?: string
          created_by?: string | null
          default_lead_days?: number
          discovered_via?: string | null
          id?: string
          in_universe?: boolean
          is_default?: boolean
          is_retailer?: boolean | null
          last_refreshed_at?: string | null
          name?: string
          notes?: string | null
          organization_id?: string
          tier?: number | null
          trust_score?: number
          updated_at?: string
          verify_before_ordering?: boolean
          verify_seller?: boolean
          website?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "vendors_created_by_fkey"
            columns: ["created_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "vendors_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      verified_supplier_product_mappings: {
        Row: {
          canonical_item_id: string
          conversion_denominator: number
          conversion_numerator: number
          evidence_id: string
          id: string
          listing_id: string
          listing_unit: string
          organization_id: string
          supplier: string
          tracking_unit: string
          variant: string
          verified_at: string
          verified_by: string
          version: string
        }
        Insert: {
          canonical_item_id: string
          conversion_denominator: number
          conversion_numerator: number
          evidence_id: string
          id?: string
          listing_id: string
          listing_unit: string
          organization_id: string
          supplier: string
          tracking_unit: string
          variant: string
          verified_at?: string
          verified_by: string
          version: string
        }
        Update: {
          canonical_item_id?: string
          conversion_denominator?: number
          conversion_numerator?: number
          evidence_id?: string
          id?: string
          listing_id?: string
          listing_unit?: string
          organization_id?: string
          supplier?: string
          tracking_unit?: string
          variant?: string
          verified_at?: string
          verified_by?: string
          version?: string
        }
        Relationships: [
          {
            foreignKeyName: "verified_supplier_product_mapp_organization_id_evidence_id_fkey"
            columns: ["organization_id", "evidence_id"]
            isOneToOne: false
            referencedRelation: "purchase_evidence"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "verified_supplier_product_mappings_canonical_item_id_fkey"
            columns: ["canonical_item_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "verified_supplier_product_mappings_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "verified_supplier_product_mappings_verified_by_fkey"
            columns: ["verified_by"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
        ]
      }
      zinc_events: {
        Row: {
          event: string
          id: string
          processed_at: string | null
          received_at: string
        }
        Insert: {
          event: string
          id: string
          processed_at?: string | null
          received_at?: string
        }
        Update: {
          event?: string
          id?: string
          processed_at?: string | null
          received_at?: string
        }
        Relationships: []
      }
      zones: {
        Row: {
          bounding_box: Json
          camera_id: string
          created_at: string
          id: string
          label: string
          organization_id: string
          updated_at: string
        }
        Insert: {
          bounding_box: Json
          camera_id: string
          created_at?: string
          id?: string
          label: string
          organization_id: string
          updated_at?: string
        }
        Update: {
          bounding_box?: Json
          camera_id?: string
          created_at?: string
          id?: string
          label?: string
          organization_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "zones_camera_id_fkey"
            columns: ["camera_id"]
            isOneToOne: false
            referencedRelation: "cameras"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "zones_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      pos_consumption_evidence_v1: {
        Row: {
          connection_id: string | null
          id: string | null
          ingested_at: string | null
          organization_id: string | null
          provider: string | null
          snapshot: Json | null
          source_receipt_id: string | null
        }
        Relationships: [
          {
            foreignKeyName: "pos_shadow_observations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      purchase_fact_allocations_v1: {
        Row: {
          amount_minor: string | null
          evidence_id: string | null
          id: string | null
          organization_id: string | null
          related_event_id: string | null
          spend_event_id: string | null
        }
        Insert: {
          amount_minor?: never
          evidence_id?: string | null
          id?: string | null
          organization_id?: string | null
          related_event_id?: string | null
          spend_event_id?: string | null
        }
        Update: {
          amount_minor?: never
          evidence_id?: string | null
          id?: string | null
          organization_id?: string | null
          related_event_id?: string | null
          spend_event_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "spend_allocations_related_org_fk"
            columns: ["organization_id", "related_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_allocations_related_org_fk"
            columns: ["organization_id", "related_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_evidence_id_fkey"
            columns: ["organization_id", "evidence_id"]
            isOneToOne: false
            referencedRelation: "purchase_evidence"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_spend_event_id_fkey"
            columns: ["organization_id", "spend_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_evidence_allocations_organization_id_spend_event_id_fkey"
            columns: ["organization_id", "spend_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["organization_id", "id"]
          },
        ]
      }
      purchase_facts_v1: {
        Row: {
          adjustments: Json | null
          amount_basis: string | null
          amount_minor: string | null
          business_date: string | null
          buyer_user_id: string | null
          canonical_item_id: string | null
          category: string | null
          claim_id: string | null
          created_at: string | null
          currency: string | null
          currency_exponent: number | null
          evidence_version: string | null
          exact_quantity: string | null
          id: string | null
          inventory_item_id: string | null
          item_name: string | null
          measure_kind: string | null
          merchandise_minor: string | null
          organization_id: string | null
          original_event_id: string | null
          source_line_id: string | null
          source_occurred_at: string | null
          tracking_unit: string | null
          vendor_name: string | null
        }
        Insert: {
          adjustments?: Json | null
          amount_basis?: string | null
          amount_minor?: never
          business_date?: string | null
          buyer_user_id?: string | null
          canonical_item_id?: string | null
          category?: string | null
          claim_id?: string | null
          created_at?: string | null
          currency?: string | null
          currency_exponent?: number | null
          evidence_version?: string | null
          exact_quantity?: string | null
          id?: string | null
          inventory_item_id?: string | null
          item_name?: string | null
          measure_kind?: string | null
          merchandise_minor?: never
          organization_id?: string | null
          original_event_id?: string | null
          source_line_id?: string | null
          source_occurred_at?: string | null
          tracking_unit?: string | null
          vendor_name?: string | null
        }
        Update: {
          adjustments?: Json | null
          amount_basis?: string | null
          amount_minor?: never
          business_date?: string | null
          buyer_user_id?: string | null
          canonical_item_id?: string | null
          category?: string | null
          claim_id?: string | null
          created_at?: string | null
          currency?: string | null
          currency_exponent?: number | null
          evidence_version?: string | null
          exact_quantity?: string | null
          id?: string | null
          inventory_item_id?: string | null
          item_name?: string | null
          measure_kind?: string | null
          merchandise_minor?: never
          organization_id?: string | null
          original_event_id?: string | null
          source_line_id?: string | null
          source_occurred_at?: string | null
          tracking_unit?: string | null
          vendor_name?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "spend_events_buyer_user_id_fkey"
            columns: ["buyer_user_id"]
            isOneToOne: false
            referencedRelation: "users"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_claim_fk"
            columns: ["organization_id", "claim_id"]
            isOneToOne: false
            referencedRelation: "purchase_source_claims"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_events_inventory_item_id_fkey"
            columns: ["inventory_item_id"]
            isOneToOne: false
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_original_event_id_fkey"
            columns: ["original_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_original_event_id_fkey"
            columns: ["original_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "spend_events_original_org_fk"
            columns: ["organization_id", "original_event_id"]
            isOneToOne: false
            referencedRelation: "purchase_facts_v1"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "spend_events_original_org_fk"
            columns: ["organization_id", "original_event_id"]
            isOneToOne: false
            referencedRelation: "spend_events"
            referencedColumns: ["organization_id", "id"]
          },
        ]
      }
      stock_authority_health_v1: {
        Row: {
          anchor_at: string | null
          anchor_evidence: string | null
          anchor_quantity: number | null
          connection_id: string | null
          connection_status: string | null
          has_pending: boolean | null
          has_review: boolean | null
          id: string | null
          last_error_code: string | null
          last_success_at: string | null
          mapping_current: boolean | null
          mapping_version: string | null
          mode: string | null
          organization_id: string | null
          product_id: string | null
          quantity: number | null
          revision: number | null
          room_id: string | null
          source_authorized: boolean | null
          state: string | null
          unit: string | null
        }
        Relationships: [
          {
            foreignKeyName: "stock_authorities_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "source_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_inventory_item_id_fkey"
            columns: ["id"]
            isOneToOne: true
            referencedRelation: "inventory_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "canonical_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_authorities_room_id_fkey"
            columns: ["room_id"]
            isOneToOne: false
            referencedRelation: "rooms"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      accept_invitation: { Args: { p_token: string }; Returns: string }
      accept_recommendation: {
        Args: { p_note?: string; p_rec: string }
        Returns: undefined
      }
      accept_vision_detection: {
        Args: { p_camera_event: string; p_detections: Json }
        Returns: undefined
      }
      activate_camera_for_room: {
        Args: {
          p_camera_id: string
          p_frame_egress_acknowledged: boolean
          p_label: string
          p_room_id: string
        }
        Returns: undefined
      }
      add_camera_reading_to_room: {
        Args: {
          p_canonical_item_id: string
          p_display_name: string
          p_quantity: number
          p_result: string
        }
        Returns: string
      }
      admin_assert_owner_remains: {
        Args: { p_excluding: string; p_org: string }
        Returns: undefined
      }
      admin_begin_org_change: { Args: { p_org: string }; Returns: undefined }
      admin_move_user: {
        Args: { p_actor_email: string; p_to_org: string; p_user: string }
        Returns: undefined
      }
      admin_provision_user: {
        Args: {
          p_actor_email: string
          p_auth_user: string
          p_org: string
          p_role: Database["public"]["Enums"]["user_role_t"]
        }
        Returns: string
      }
      admin_set_org_deleted: {
        Args: { p_actor_email: string; p_deleted: boolean; p_org: string }
        Returns: undefined
      }
      admin_set_org_status: {
        Args: {
          p_actor_email: string
          p_billing_status: string
          p_monitoring_paused: boolean
          p_onboarding_status: Database["public"]["Enums"]["onboarding_status_t"]
          p_org: string
        }
        Returns: undefined
      }
      admin_set_user_removed: {
        Args: {
          p_actor_email: string
          p_org: string
          p_removed: boolean
          p_user: string
        }
        Returns: undefined
      }
      admin_set_user_role: {
        Args: {
          p_actor_email: string
          p_org: string
          p_role: Database["public"]["Enums"]["user_role_t"]
          p_user: string
        }
        Returns: undefined
      }
      agent_camera_reassociation_receipts: {
        Args: { p_agent_id: string; p_organization_id: string }
        Returns: Json
      }
      agent_phone_camera_setup_session: {
        Args: {
          p_agent_id: string
          p_organization_id: string
          p_session_id?: string
        }
        Returns: Json
      }
      agent_phone_camera_setup_update: {
        Args: {
          p_action: string
          p_agent_id: string
          p_organization_id: string
          p_payload: Json
          p_session_id: string
        }
        Returns: Json
      }
      ai_credit_state: {
        Args: { p_org: string }
        Returns: {
          included_micros: number
          included_used_micros: number
          purchased_granted_micros: number
          purchased_spent_micros: number
        }[]
      }
      ai_spend_by_kind: {
        Args: { p_org: string }
        Returns: {
          calls: number
          cost_micros: number
          kind: string
        }[]
      }
      apply_inference_result: { Args: { p_result: string }; Returns: undefined }
      apply_inference_result_validated_core: {
        Args: { p_result: string }
        Returns: undefined
      }
      apply_inventory_change: {
        Args: {
          p_camera_event?: string
          p_delta: number
          p_item: string
          p_notes?: string
          p_org: string
          p_source: Database["public"]["Enums"]["inventory_change_source_t"]
          p_user?: string
        }
        Returns: string
      }
      apply_inventory_change_v2: {
        Args: {
          p_delta: number
          p_item: string
          p_resolution_proof: Json
          p_source: Database["public"]["Enums"]["inventory_change_source_t"]
        }
        Returns: string
      }
      apply_semantic_camera_result: {
        Args: { p_result: string }
        Returns: undefined
      }
      apply_transfer: {
        Args: {
          p_confidence?: number
          p_from_item: string
          p_notes?: string
          p_quantity: number
          p_source?: Database["public"]["Enums"]["transfer_source_t"]
          p_to_room_id: string
        }
        Returns: Json
      }
      apply_transfer_idempotent: {
        Args: {
          p_confidence?: number
          p_from_item: string
          p_notes?: string
          p_quantity: number
          p_request_id: string
          p_source?: Database["public"]["Enums"]["transfer_source_t"]
          p_to_room_id: string
        }
        Returns: Json
      }
      approve_inference_result_items: {
        Args: { p_items: Json; p_result: string }
        Returns: undefined
      }
      approve_request: { Args: { p_request: string }; Returns: Json }
      assert_can_decide_request: {
        Args: {
          p_request: Database["public"]["Tables"]["stock_requests"]["Row"]
        }
        Returns: string
      }
      audit_log_write: {
        Args: {
          p_action: Database["public"]["Enums"]["audit_action_t"]
          p_actor: string
          p_actor_email: string
          p_metadata?: Json
          p_org: string
          p_target_id?: string
          p_target_type?: string
        }
        Returns: string
      }
      automatic_policy_bindings_v1: {
        Args: { c: Json; p_org: string }
        Returns: Json
      }
      automatic_policy_config_valid_v1: { Args: { c: Json }; Returns: boolean }
      begin_camera_stock_review: { Args: { p_camera: string }; Returns: Json }
      begin_clover_oauth_v1: {
        Args: { p_browser_hash: string; p_consent: Json; p_state_hash: string }
        Returns: undefined
      }
      begin_mailbox_oauth_v1: {
        Args: {
          p_challenge: string
          p_consent: Json
          p_organization: string
          p_state_hash: string
        }
        Returns: undefined
      }
      begin_square_oauth_v1: {
        Args: { p_browser_hash: string; p_consent: Json; p_state_hash: string }
        Returns: undefined
      }
      bulk_apply_inventory_changes: { Args: { p_changes: Json }; Returns: Json }
      bulk_move_to_room: {
        Args: { p_item_ids: string[]; p_to_room_id: string }
        Returns: Json
      }
      bulk_soft_remove_inventory_items: {
        Args: { p_items: Json }
        Returns: Json
      }
      bulk_update_inventory_metadata: { Args: { p_items: Json }; Returns: Json }
      camera_ai_included_micros: {
        Args: {
          p_organization: Database["public"]["Tables"]["organizations"]["Row"]
        }
        Returns: number
      }
      camera_catalog_version: {
        Args: {
          p_model: string
          p_org: string
          p_policy_id?: string
          p_room: string
        }
        Returns: string
      }
      camera_health_counters_valid: { Args: { p: Json }; Returns: boolean }
      camera_health_merge: { Args: { p_new: Json; p_old: Json }; Returns: Json }
      camera_monitoring_config_revision: {
        Args: { p_box: Json; p_room: string }
        Returns: string
      }
      camera_placement_summary: {
        Args: { p_camera_ids: string[]; p_scene_since: string; p_since: string }
        Returns: {
          camera_id: string
          monitored_seconds: number
          reaches_sent: number
          scene_checks_moved: number
          scene_checks_steady: number
          windows_inside_palm: number
          windows_rejected: number
        }[]
      }
      camera_product_text: { Args: { p_text: string }; Returns: string }
      camera_reconnect_snapshot: {
        Args: { p_camera: Database["public"]["Tables"]["cameras"]["Row"] }
        Returns: Json
      }
      camera_review_holds: {
        Args: { p_result_ids: string[] }
        Returns: {
          blocking_result_id: string
          hold: string
          inventory_item_id: string
          result_id: string
        }[]
      }
      camera_room_product_catalog: {
        Args: { p_organization_id: string; p_room_id: string }
        Returns: Json
      }
      camera_scorecard: {
        Args: {
          p_from?: string
          p_org?: string
          p_query: string
          p_to?: string
        }
        Returns: Json
      }
      camera_stock_count_preflight: {
        Args: { p_camera: string }
        Returns: Json
      }
      claim_account_deletion: {
        Args: {
          p_case_id: string
          p_manifest_sha256: string
          p_operator_ref: string
          p_requested_at: string
          p_retain_until: string
          p_user_id: string
        }
        Returns: Json
      }
      claim_purchase_file_v1: {
        Args: { p_connection: string; p_file: string; p_token: string }
        Returns: Json
      }
      clover_assert_binding_v1: {
        Args: { p_proof: string; p_state_hash: string }
        Returns: {
          binding_hash: string | null
          browser_hash: string
          connection_generation: number | null
          connection_id: string | null
          consent: Json
          consumed_at: string | null
          created_at: string
          expires_at: string
          organization_id: string
          provider: string
          state_hash: string
          user_id: string
        }
        SetofOptions: {
          from: "*"
          to: "pos_oauth_states"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      clover_connections_v1: { Args: never; Returns: Json }
      clover_due_work_v1: { Args: never; Returns: Json }
      clover_mapping_units_v1: {
        Args: { p_catalog_ids: string[]; p_connection: string; p_token: string }
        Returns: Json
      }
      clover_poll_v1: {
        Args: {
          p_connection: string
          p_error?: string
          p_phase: string
          p_token: string
        }
        Returns: undefined
      }
      clover_review_hint_v1: {
        Args: { p_connection: string; p_intake: string; p_token: string }
        Returns: undefined
      }
      clover_source_control_v1: {
        Args: { p_action: string; p_connection: string }
        Returns: undefined
      }
      commit_camera_stock_review:
        | { Args: { p_lines: Json; p_ticket: string }; Returns: Json }
        | {
            Args: {
              p_accept_unconfirmed: boolean
              p_lines: Json
              p_ticket: string
            }
            Returns: Json
          }
      commit_pos_snapshot_v1: {
        Args: {
          p_connection: string
          p_hint: string
          p_snapshot: Json
          p_token: string
        }
        Returns: Json
      }
      commit_pos_source_v1: {
        Args: { p_connection: string; p_intake: string; p_token: string }
        Returns: Json
      }
      commit_scan_count: {
        Args: { p_lines: Json; p_request_id: string; p_room: string }
        Returns: Json
      }
      complete_clover_source_v1: {
        Args: {
          p_client_id: string
          p_connection: string
          p_envelope: Json
          p_generation: number
          p_proof: string
          p_state_hash: string
        }
        Returns: undefined
      }
      complete_gmail_source_v1: {
        Args: {
          p_connection: string
          p_envelope: Json
          p_generation: number
          p_history_id: string
          p_proof: string
          p_state_hash: string
        }
        Returns: undefined
      }
      complete_square_source_v1: {
        Args: {
          p_client_id: string
          p_connection: string
          p_envelope: Json
          p_generation: number
          p_proof: string
          p_state_hash: string
        }
        Returns: undefined
      }
      confirm_invoice_parse: {
        Args: { p_confirmed_lines: Json; p_invoice: string }
        Returns: undefined
      }
      confirm_purchase_file_record_v1: {
        Args: {
          p_file: string
          p_hash: string
          p_record_id: string
          p_review: Json
        }
        Returns: Json
      }
      confirm_purchase_invoice_v1: { Args: { p_input: Json }; Returns: Json }
      confirm_reorder_threshold: {
        Args: { p_final: number; p_proposal: string }
        Returns: undefined
      }
      consume_clover_oauth_v1: {
        Args: { p_browser_hash: string; p_state_hash: string }
        Returns: Json
      }
      consume_mailbox_oauth_v1: {
        Args: {
          p_challenge: string
          p_organization: string
          p_state_hash: string
        }
        Returns: Json
      }
      consume_mailbox_oauth_v2: {
        Args: {
          p_challenge: string
          p_organization: string
          p_state_hash: string
        }
        Returns: Json
      }
      consume_square_oauth_v1: {
        Args: { p_browser_hash: string; p_state_hash: string }
        Returns: Json
      }
      consumption_context_valid_v1: { Args: { v: Json }; Returns: boolean }
      control_stock_authority_v1: { Args: { p_input: Json }; Returns: Json }
      create_building: {
        Args: { p_address?: string; p_name: string }
        Returns: string
      }
      create_inventory_item: {
        Args: {
          p_canonical_item_id: string
          p_display_name: string
          p_initial_quantity: number
          p_room_id?: string
          p_source: Database["public"]["Enums"]["inventory_change_source_t"]
          p_zone_id?: string
        }
        Returns: string
      }
      create_invitation: {
        Args: {
          p_email: string
          p_role?: Database["public"]["Enums"]["user_role_t"]
        }
        Returns: string
      }
      create_mobile_location: {
        Args: {
          p_address?: string
          p_building_id?: string
          p_command: string
          p_name: string
          p_request_id: string
        }
        Returns: Json
      }
      create_org_with_locations: {
        Args: {
          p_location_names: string[]
          p_name: string
          p_optimization_mode?: string
          p_vertical: Database["public"]["Enums"]["vertical_t"]
          p_vertical_subtype?: string
        }
        Returns: string
      }
      create_request_basket_idempotent: {
        Args: {
          p_actor: string
          p_input: Json
          p_lines: Json
          p_organization: string
          p_request_id: string
          p_skipped: Json
        }
        Returns: Json
      }
      create_room: {
        Args: { p_location_id?: string; p_name: string }
        Returns: string
      }
      current_organization_id: { Args: never; Returns: string }
      delete_building: { Args: { p_id: string }; Returns: undefined }
      delete_room: { Args: { p_id: string }; Returns: Json }
      deny_request: {
        Args: { p_reason: string; p_request: string }
        Returns: Json
      }
      detach_camera_from_room: {
        Args: { p_camera_id: string; p_room_id: string }
        Returns: undefined
      }
      dismiss_recommendation: {
        Args: { p_note?: string; p_rec: string }
        Returns: undefined
      }
      engine_cache_vendor_price: {
        Args: {
          p_inventory_item: string
          p_org: string
          p_pack_size: number
          p_shipping: number
          p_source: string
          p_unit_price: number
          p_vendor_name: string
          p_vendor_website: string
        }
        Returns: string
      }
      engine_record_price_comparison_v1: {
        Args: {
          p_actor: string
          p_identifier: string
          p_item: string
          p_offer: Json
          p_org: string
          p_request: Json
        }
        Returns: string
      }
      engine_set_verdict: {
        Args: {
          p_org: string
          p_price_context: Json
          p_rec: string
          p_substitute_tier: string
          p_verdict: string
          p_verdict_reason: string
        }
        Returns: undefined
      }
      engine_update_rec_urgency: {
        Args: {
          p_days_until_stockout: number
          p_inventory_item: string
          p_org: string
          p_urgency: Database["public"]["Enums"]["urgency_level_t"]
        }
        Returns: undefined
      }
      engine_upsert_savings_rec: {
        Args: {
          p_canonical_item: string
          p_current_unit_price: number
          p_days_until_stockout: number
          p_est_annual_savings: number
          p_inventory_item: string
          p_kind: Database["public"]["Enums"]["recommendation_kind_t"]
          p_landed_cost: number
          p_org: string
          p_pack_size: number
          p_shipping: number
          p_shipping_impact: Json
          p_source: string
          p_taxes_fees: number
          p_unit_price: number
          p_urgency_level: Database["public"]["Enums"]["urgency_level_t"]
          p_vendor_name: string
          p_vendor_website: string
          p_why: string
        }
        Returns: string
      }
      ensure_receiving_room: { Args: { p_org: string }; Returns: string }
      ensure_unassigned_room: { Args: { p_org: string }; Returns: string }
      gemini_vision_daily_totals: {
        Args: { p_from: string; p_to: string }
        Returns: {
          cost_micros: number
          day_utc: string
          reads: number
          unpriced_reads: number
        }[]
      }
      gmail_accept_page_v1: {
        Args: {
          p_connection: string
          p_expected: Json
          p_messages: Json
          p_next: Json
          p_token: string
          p_version: number
        }
        Returns: Json
      }
      gmail_assert_binding_v1: {
        Args: { p_proof: string; p_state_hash: string }
        Returns: {
          binding_hash: string | null
          challenge: string
          connection_generation: number | null
          connection_id: string | null
          consent: Json
          consumed_at: string | null
          created_at: string
          expires_at: string
          organization_id: string
          state_hash: string
          user_id: string
        }
        SetofOptions: {
          from: "*"
          to: "mailbox_oauth_states"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      gmail_assert_claim_v1: {
        Args: { p_connection: string; p_intake: string; p_token: string }
        Returns: {
          attempts: number
          completed_at: string | null
          connection_id: string
          effective_at: string | null
          id: string
          last_error_code: string | null
          lease_token: string | null
          lease_until: string | null
          object_id: string
          organization_id: string
          payload: Json
          payload_hash: string
          processing_finished_at: string | null
          receipt: Json | null
          received_at: string
          retry_at: string
          review_document: Json | null
          review_started_at: string | null
          revision: string
          state: string
        }
        SetofOptions: {
          from: "*"
          to: "source_intake"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      gmail_begin_poll_v1: {
        Args: { p_connection: string; p_token: string }
        Returns: undefined
      }
      gmail_connections_v1: { Args: never; Returns: Json }
      gmail_document_part_v1: {
        Args: {
          p_connection: string
          p_hash: string
          p_intake: string
          p_mime: string
          p_token: string
        }
        Returns: Json
      }
      gmail_due_sources_v1: { Args: never; Returns: Json }
      gmail_due_work_v1: { Args: never; Returns: Json }
      gmail_finish_capture_v1: {
        Args: {
          p_connection: string
          p_gaps: string[]
          p_intake: string
          p_reviews: string[]
          p_state: string
          p_token: string
        }
        Returns: undefined
      }
      gmail_finish_poll_v1: {
        Args: { p_connection: string; p_error?: string; p_token: string }
        Returns: undefined
      }
      gmail_request_poll_v1: {
        Args: { p_connection: string }
        Returns: undefined
      }
      gmail_stage_review_v1: {
        Args: {
          p_connection: string
          p_input: Json
          p_intake: string
          p_part: string
          p_token: string
        }
        Returns: string
      }
      gmail_sync_progress_v1: { Args: { p_connection: string }; Returns: Json }
      import_purchase_record_v1: { Args: { p_input: Json }; Returns: Json }
      invalidate_procurement_cohort_v1: {
        Args: { p_organization_id: string }
        Returns: string
      }
      inventory_product_label_words: {
        Args: { p_text: string }
        Returns: string
      }
      invoice_capture_assert_access_v1: { Args: never; Returns: undefined }
      invoice_capture_json_v1: {
        Args: {
          r: Database["public"]["Tables"]["invoice_capture_reviews"]["Row"]
        }
        Returns: Json
      }
      invoice_capture_json_v2: {
        Args: {
          r: Database["public"]["Tables"]["invoice_capture_reviews"]["Row"]
        }
        Returns: Json
      }
      invoice_capture_legacy_visible_v1: {
        Args: { p_id: string }
        Returns: boolean
      }
      invoice_capture_source_allowed_v1: {
        Args: { p_path: string }
        Returns: boolean
      }
      invoice_capture_source_protected_v1: {
        Args: { p_org: string; p_path: string }
        Returns: boolean
      }
      is_owner_or_manager: { Args: never; Returns: boolean }
      is_stale: {
        Args: { rec: Database["public"]["Tables"]["recommendations"]["Row"] }
        Returns: boolean
      }
      items_in_location: {
        Args: { p_limit?: number; p_location: string; p_org: string }
        Returns: Json
      }
      list_expired_storage_objects: {
        Args: { p_bucket: string; p_cutoff: string; p_limit?: number }
        Returns: string[]
      }
      list_purchase_files_v1: { Args: never; Returns: Json }
      load_invoice_capture_v1: {
        Args: {
          p_after?: string
          p_id?: string
          p_products?: string[]
          p_query?: string
        }
        Returns: Json
      }
      load_invoice_capture_v2: {
        Args: {
          p_after?: string
          p_id?: string
          p_products?: string[]
          p_query?: string
        }
        Returns: Json
      }
      load_purchase_history_v1: {
        Args: { p_after?: string; p_limit?: number; p_run?: string }
        Returns: Json
      }
      load_purchase_reconciliation_v1: {
        Args: { p_claim: string }
        Returns: Json
      }
      load_purchase_review_targets_v1: {
        Args: {
          p_after?: string
          p_ids?: string[]
          p_kind?: string
          p_query?: string
          p_review: string
        }
        Returns: Json
      }
      load_repeat_purchases_v1: {
        Args: { p_org: string; p_request: Json }
        Returns: Json
      }
      load_spend_metrics_v1: {
        Args: { p_org: string; p_request: Json }
        Returns: Json
      }
      load_stock_authority_controls_v1: {
        Args: { p_after?: string }
        Returns: Json
      }
      manage_own_account_deletion: {
        Args: { p_action: string; p_confirmation?: string }
        Returns: Json
      }
      mark_request_sent: { Args: { p_request: string }; Returns: Json }
      match_inventory_item: {
        Args: { p_name: string; p_org: string; p_room: string }
        Returns: Record<string, unknown>
      }
      merge_inventory_skus: {
        Args: { p_loser_canonical_id: string; p_survivor_canonical_id: string }
        Returns: Json
      }
      mobile_write_claim: {
        Args: { p_command: string; p_request_id: string }
        Returns: string
      }
      mobile_write_complete: {
        Args: { p_claim: string; p_receipt: Json }
        Returns: undefined
      }
      mobile_write_receipt: {
        Args: { p_command: string; p_request_id: string }
        Returns: Json
      }
      move_room_to_building: {
        Args: { p_building: string; p_room: string }
        Returns: undefined
      }
      mutate_automatic_policy_v1: {
        Args: { p_command: Json; p_expected_revision: number }
        Returns: {
          authorized_at: string | null
          authorized_by: string | null
          bindings: Json
          config: Json
          mode: string
          organization_id: string
          revision: number
          updated_at: string
          updated_by: string | null
        }
        SetofOptions: {
          from: "*"
          to: "automatic_order_policies"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      mutate_procurement_cohort_consent_v1: {
        Args: { p_command: Json }
        Returns: Json
      }
      nil_uuid: { Args: never; Returns: string }
      org_setting: { Args: { p_key: string; p_org: string }; Returns: Json }
      phone_camera_setup_commit: {
        Args: { p_monitoring_acknowledged: boolean; p_session_id: string }
        Returns: Json
      }
      phone_camera_setup_revoke: {
        Args: { p_session_id: string }
        Returns: Json
      }
      phone_camera_setup_session: {
        Args: { p_session_id: string }
        Returns: Json
      }
      phone_camera_setup_start: {
        Args: { p_agent_id: string; p_nonce_hash: string; p_request_id: string }
        Returns: Json
      }
      post_purchase_evidence_v1: { Args: { p_input: Json }; Returns: Json }
      prepare_clover_source_v1: {
        Args: { p_merchant: string; p_proof: string; p_state_hash: string }
        Returns: Json
      }
      prepare_gmail_source_v1: {
        Args: { p_mailbox: string; p_proof: string; p_state_hash: string }
        Returns: Json
      }
      prepare_square_source_v1: {
        Args: { p_merchant: string; p_proof: string; p_state_hash: string }
        Returns: Json
      }
      price_history_for_item: {
        Args: { p_item: string; p_org: string; p_since: string }
        Returns: {
          is_current: boolean
          observed_at: string
          pack_size: number
          source: string
          unit_landed_cost: number
        }[]
      }
      price_is_stale: {
        Args: { p_org: string; p_quoted_at: string }
        Returns: boolean
      }
      process_purchase_history_v1: {
        Args: { p_batch: string; p_limit?: number; p_run: string }
        Returns: Json
      }
      procurement_cohort_epoch_v1: { Args: never; Returns: string }
      propose_reorder_threshold: {
        Args: { p_basis: Json; p_item: string; p_suggested: number }
        Returns: string
      }
      publish_procurement_cohort_v1: {
        Args: { p_expected_epoch: string; p_release: Json }
        Returns: Json
      }
      purchase_allocate_fact_v1: {
        Args: {
          p_amount: string
          p_evidence: string
          p_source: string
          p_target: string
        }
        Returns: string
      }
      purchase_assert_object_v1: {
        Args: { p_keys: string[]; p_required: string[]; p_value: Json }
        Returns: undefined
      }
      purchase_file_targets_v1: {
        Args: { p_file: string; p_record_id: string }
        Returns: Json
      }
      purchase_financial_candidates_v1: {
        Args: { p_identity: Json; p_type: string }
        Returns: Json
      }
      purchase_history_assert_access_v1: { Args: never; Returns: undefined }
      purchase_history_sources_v1:
        | {
            Args: never
            Returns: {
              fingerprint: string
              source_key: string
              value: Json
            }[]
          }
        | {
            Args: { p_unverified_only: boolean }
            Returns: {
              fingerprint: string
              source_key: string
              value: Json
            }[]
          }
      purchase_match_candidates_v1: {
        Args: { p_identity: Json }
        Returns: Json
      }
      purchase_personalization_source_allowed_v1: {
        Args: { p_evidence: string; p_org: string }
        Returns: boolean
      }
      purge_deleted_organizations: { Args: never; Returns: number }
      read_procurement_cohort_source_v1: {
        Args: { p_quarter: string }
        Returns: Json
      }
      read_procurement_cohort_v1: {
        Args: { p_organization_id: string; p_release_id: string }
        Returns: Json
      }
      read_purchase_file_v1: { Args: { p_file: string }; Returns: Json }
      reassociate_saved_camera: {
        Args: {
          p_agent_id: string
          p_candidate_camera_id: string
          p_expected_candidate: Json
          p_expected_saved: Json
          p_local_connection: Json
          p_request_id: string
          p_saved_camera_id: string
        }
        Returns: Json
      }
      rec_lifecycle_mark_in_transit: {
        Args: { p_org: string; p_rec: string }
        Returns: undefined
      }
      rec_lifecycle_mark_purchased: {
        Args: { p_expected_qty?: number; p_rec: string }
        Returns: undefined
      }
      rec_lifecycle_revert_ordered: {
        Args: { p_org: string; p_rec: string }
        Returns: undefined
      }
      rec_receive: {
        Args: {
          p_expected_qty: number
          p_invoice: string
          p_rec: string
          p_received_qty: number
          p_reconcile_status: Database["public"]["Enums"]["reconcile_status_t"]
        }
        Returns: undefined
      }
      receive_delivery_exception: {
        Args: {
          p_kind: string
          p_notes: string
          p_recommendation: string
          p_rejected_quantity: number
          p_request_id: string
          p_usable_quantity: number
        }
        Returns: Json
      }
      receive_matched_delivery: {
        Args: {
          p_canonical: string
          p_expected_qty: number
          p_invoice: string
          p_item: string
          p_name: string
          p_proof: Json
          p_quantity: number
          p_rec: string
          p_reconcile_status: Database["public"]["Enums"]["reconcile_status_t"]
          p_stage_receiving: boolean
          p_zone: string
        }
        Returns: string
      }
      receive_request: {
        Args: {
          p_org: string
          p_received_by?: string
          p_received_quantity: number
          p_request: string
          p_room_id: string
          p_submitter: string
        }
        Returns: Json
      }
      reconcile_source_receipt_v1: { Args: { p_input: Json }; Returns: Json }
      record_account_deletion_step: {
        Args: {
          p_case_id: string
          p_evidence_ref: string
          p_operator_ref: string
          p_step: string
        }
        Returns: Json
      }
      record_agent_health: {
        Args: {
          p_agent_counters?: Json
          p_agent_id: string
          p_camera_counters?: Json
          p_lifecycle?: Json
          p_organization_id: string
        }
        Returns: Json
      }
      record_ai_spend: {
        Args: {
          p_cache_read_tokens: number
          p_cache_write_tokens: number
          p_cost_micros?: number
          p_input_tokens: number
          p_kind: string
          p_model: string
          p_org: string
          p_output_tokens: number
          p_provider: string
        }
        Returns: undefined
      }
      record_camera_clip_consent: {
        Args: { p_camera_id: string; p_consent_version: string }
        Returns: Json
      }
      record_guest_scan_upload: {
        Args: {
          p_byte_size?: number
          p_mime?: string
          p_org: string
          p_source?: string
          p_storage_key: string
        }
        Returns: string
      }
      record_guest_tos_ack: {
        Args: {
          p_org: string
          p_room_id: string
          p_submitter: string
          p_version: number
        }
        Returns: undefined
      }
      record_pos_shadow_v1: {
        Args: {
          p_connection: string
          p_organization: string
          p_provider: string
          p_snapshot: Json
          p_source_receipt: string
        }
        Returns: string
      }
      record_scan_upload: {
        Args: {
          p_byte_size?: number
          p_mime?: string
          p_source?: string
          p_storage_key: string
        }
        Returns: string
      }
      redact_camera_label_text: {
        Args: { p_before: string; p_limit?: number }
        Returns: number
      }
      register_device_token: {
        Args: { p_platform: string; p_token: string }
        Returns: undefined
      }
      reject_all_inference_results: {
        Args: { p_camera?: string }
        Returns: number
      }
      reject_inference_result: {
        Args: { p_result: string }
        Returns: undefined
      }
      reject_reorder_threshold: {
        Args: { p_proposal: string }
        Returns: undefined
      }
      release_held_camera_readings: {
        Args: { p_item: string; p_org: string }
        Returns: number
      }
      remove_camera_safely: { Args: { p_camera_id: string }; Returns: Json }
      remove_member: { Args: { p_user: string }; Returns: undefined }
      rename_building: {
        Args: { p_address?: string; p_id: string; p_name: string }
        Returns: undefined
      }
      rename_room: {
        Args: { p_id: string; p_name: string }
        Returns: undefined
      }
      replace_camera_for_room: {
        Args: {
          p_camera_id: string
          p_expected_camera_id: string
          p_frame_egress_acknowledged: boolean
          p_label: string
          p_room_id: string
        }
        Returns: undefined
      }
      resolve_conflict: {
        Args: { p_conflict: string; p_resolution: Json }
        Returns: undefined
      }
      resolve_delivery_exception: {
        Args: { p_exception: string; p_note: string }
        Returns: undefined
      }
      resolve_exact_canonical_product: {
        Args: {
          p_alt_name: string
          p_category: string
          p_expected_catalog?: Json
          p_name: string
          p_unit: string
          p_vertical: Database["public"]["Enums"]["vertical_t"]
        }
        Returns: {
          alt_names: string[]
          canonical_name: string
          category: string
          id: string
          unit_of_measure: string
        }[]
      }
      resolve_identifier: {
        Args: {
          p_hint: Database["public"]["Enums"]["identifier_type_t"]
          p_raw: string
        }
        Returns: {
          type: Database["public"]["Enums"]["identifier_type_t"]
          value: string
        }[]
      }
      restore_camera: { Args: { p_camera_id: string }; Returns: undefined }
      restore_inventory_item: { Args: { p_item: string }; Returns: undefined }
      resume_camera_monitoring: {
        Args: { p_camera_id: string }
        Returns: undefined
      }
      retailer_connection_delete: { Args: { p_id: string }; Returns: undefined }
      retailer_connection_upsert_for_org: {
        Args: {
          p_connected_by: string
          p_external_ref: string
          p_organization_id: string
          p_provider: string
          p_retailer: string
        }
        Returns: string
      }
      retailer_order_prepare: {
        Args: {
          p_connection: string
          p_key: string
          p_lines: Json
          p_max_price: number
          p_ship_to: Json
        }
        Returns: {
          id: string
          provider_order_id: string
          status: Database["public"]["Enums"]["retailer_order_status_t"]
        }[]
      }
      retain_purchase_file_v1: { Args: { p_input: Json }; Returns: Json }
      retain_purchase_file_v2: {
        Args: { p_authorization: string; p_input: Json }
        Returns: Json
      }
      review_procurement_cohort_source_v1: {
        Args: { p_command: Json }
        Returns: Json
      }
      revoke_agent: { Args: { p_agent_id: string }; Returns: undefined }
      revoke_invitation: { Args: { p_token: string }; Returns: undefined }
      role_has_capability: {
        Args: { p_cap: string; p_user: string }
        Returns: boolean
      }
      room_qr_add_item: {
        Args: {
          p_canonical_item_id: string
          p_display_name: string
          p_org: string
          p_qty: number
          p_room_id: string
          p_submitter: string
        }
        Returns: string
      }
      room_qr_bulk_move_items: {
        Args: {
          p_from_room_id: string
          p_lines: Json
          p_org: string
          p_submitter: string
          p_to_room_id: string
        }
        Returns: Json
      }
      room_qr_consume: {
        Args: {
          p_item: string
          p_org: string
          p_qty: number
          p_room_id: string
          p_submitter: string
        }
        Returns: Json
      }
      room_qr_move_item: {
        Args: {
          p_from_item: string
          p_from_room_id: string
          p_org: string
          p_qty: number
          p_submitter: string
          p_to_room_id: string
        }
        Returns: Json
      }
      room_qr_request_stock: {
        Args: {
          p_canonical_item_id: string
          p_display_name: string
          p_org: string
          p_qty: number
          p_recipient_location?: string
          p_recipient_user?: string
          p_room_id: string
          p_submitter: string
        }
        Returns: string
      }
      search_inventory_fuzzy: {
        Args: { p_limit?: number; p_org: string; p_query: string }
        Returns: {
          category: string
          display_name: string
          id: string
          location: string
          quantity_on_hand: number
          reorder_point: number
          score: number
          unit: string
          zone: string
        }[]
      }
      select_inventory_listing_v1: { Args: { p_input: Json }; Returns: Json }
      set_camera_autonomous_mode: {
        Args: { p_enabled: boolean }
        Returns: Json
      }
      set_inventory_unit_cost: {
        Args: { p_item: string; p_unit_cost: number }
        Returns: undefined
      }
      set_org_setting: {
        Args: { p_key: string; p_value: Json }
        Returns: undefined
      }
      set_pos_product_mapping_v1: { Args: { p_input: Json }; Returns: string }
      set_price_watches: {
        Args: { p_item: string; p_vendor_ids: string[] }
        Returns: string[]
      }
      set_purchase_review_personalization_v1: {
        Args: {
          p_enabled: boolean
          p_expected: boolean
          p_request: string
          p_review: string
        }
        Returns: Json
      }
      set_repeat_preference_v1: {
        Args: { p_preference: string; p_product: string }
        Returns: Json
      }
      set_room_camera: {
        Args: { p_camera_id: string; p_id: string }
        Returns: undefined
      }
      snooze_recommendation: {
        Args: { p_rec: string; p_until: string }
        Returns: undefined
      }
      soft_remove_inventory_item: {
        Args: { p_item: string; p_reason?: string }
        Returns: undefined
      }
      source_accept_object_v1: {
        Args: { p_connection: string; p_object: Json }
        Returns: string
      }
      source_accept_page_v1: {
        Args: {
          p_connection: string
          p_next: Json
          p_objects: Json
          p_token: string
          p_version: number
        }
        Returns: Json
      }
      source_assert_operator_v1: {
        Args: { p_connection: string }
        Returns: {
          account_key: string
          checkpoint: Json
          checkpoint_version: number
          consent: Json
          created_at: string
          generation: number
          id: string
          last_error_code: string | null
          last_success_at: string | null
          lease_token: string | null
          lease_until: string | null
          next_poll_at: string | null
          operator_id: string
          organization_id: string
          own_analytics: boolean
          own_personalization: boolean
          poll_attempts: number
          provider: string
          purpose: string
          source_effective_at: string | null
          status: string
          updated_at: string
        }
        SetofOptions: {
          from: "*"
          to: "source_connections"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      source_assert_worker_v1: {
        Args: { p_connection: string; p_token: string }
        Returns: {
          account_key: string
          checkpoint: Json
          checkpoint_version: number
          consent: Json
          created_at: string
          generation: number
          id: string
          last_error_code: string | null
          last_success_at: string | null
          lease_token: string | null
          lease_until: string | null
          next_poll_at: string | null
          operator_id: string
          organization_id: string
          own_analytics: boolean
          own_personalization: boolean
          poll_attempts: number
          provider: string
          purpose: string
          source_effective_at: string | null
          status: string
          updated_at: string
        }
        SetofOptions: {
          from: "*"
          to: "source_connections"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      source_claim_v1: {
        Args: { p_connection: string; p_token: string }
        Returns: Json
      }
      source_connection_create_v1: { Args: { p_input: Json }; Returns: string }
      source_control_v1: {
        Args: { p_action: string; p_connection: string }
        Returns: undefined
      }
      source_credential_bind_v1: {
        Args: {
          p_connection: string
          p_envelope: Json
          p_generation: number
          p_provider: string
        }
        Returns: undefined
      }
      source_credential_read_v1: {
        Args: { p_connection: string; p_token: string }
        Returns: Json
      }
      source_credential_save_v1: {
        Args: {
          p_connection: string
          p_envelope: Json
          p_token: string
          p_version: number
        }
        Returns: undefined
      }
      source_credential_validate_v1: {
        Args: { p_envelope: Json }
        Returns: undefined
      }
      source_extraction_reserve_v1: {
        Args: {
          p_attempt: number
          p_connection: string
          p_intake: string
          p_max_output: number
          p_model: string
          p_part: string
          p_token: string
        }
        Returns: Json
      }
      source_extraction_settle_v1: {
        Args: { p_cost: number; p_response: Json; p_token: string }
        Returns: undefined
      }
      source_fail_v1: {
        Args: {
          p_code: string
          p_connection: string
          p_intake: string
          p_token: string
        }
        Returns: undefined
      }
      source_health_v1: { Args: never; Returns: Json }
      source_health_v2: { Args: never; Returns: Json }
      source_health_v3: { Args: never; Returns: Json }
      source_revoked_v1: {
        Args: { p_connection: string; p_token: string }
        Returns: undefined
      }
      source_worker_lease_v1: {
        Args: { p_connection: string; p_provider: string }
        Returns: Json
      }
      source_worker_release_v1: {
        Args: { p_connection: string; p_error?: string; p_token: string }
        Returns: undefined
      }
      spend_metric_rows_v1: {
        Args: { p_org: string; p_request: Json }
        Returns: {
          eligible: boolean
          id: string
          ingested_at: string
          value: Json
        }[]
      }
      square_accept_event_v1: {
        Args: {
          p_client_id: string
          p_created_at: string
          p_environment: string
          p_event_id: string
          p_hints: Json
          p_merchant: string
          p_revoked_at?: string
        }
        Returns: Json
      }
      square_assert_binding_v1: {
        Args: { p_proof: string; p_state_hash: string }
        Returns: {
          binding_hash: string | null
          browser_hash: string
          connection_generation: number | null
          connection_id: string | null
          consent: Json
          consumed_at: string | null
          created_at: string
          expires_at: string
          organization_id: string
          provider: string
          state_hash: string
          user_id: string
        }
        SetofOptions: {
          from: "*"
          to: "pos_oauth_states"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      square_connections_v1: { Args: never; Returns: Json }
      square_due_work_v1: { Args: never; Returns: Json }
      square_mapping_units_v1: {
        Args: { p_catalog_ids: string[]; p_connection: string; p_token: string }
        Returns: Json
      }
      square_poll_v1: {
        Args: {
          p_connection: string
          p_error?: string
          p_phase: string
          p_token: string
        }
        Returns: undefined
      }
      square_review_hint_v1: {
        Args: {
          p_connection: string
          p_intake: string
          p_reason: string
          p_token: string
        }
        Returns: undefined
      }
      square_source_control_v1: {
        Args: { p_action: string; p_connection: string }
        Returns: undefined
      }
      stage_purchase_file_v1: {
        Args: {
          p_connection: string
          p_document: Json
          p_file: string
          p_hash: string
          p_token: string
        }
        Returns: undefined
      }
      start_camera_stock_count: {
        Args: { p_camera: string; p_discard_waiting: boolean }
        Returns: Json
      }
      start_purchase_history_v1: { Args: { p_run: string }; Returns: Json }
      sync_billing_entitlements: {
        Args: {
          p_extra_cameras: number
          p_force?: boolean
          p_organization_id: string
          p_plan: string
        }
        Returns: undefined
      }
      sync_paid_camera_credit: {
        Args: {
          p_extra_cameras: number
          p_invoice_id: string
          p_organization_id: string
          p_period_end: string
          p_period_start: string
          p_plan: string
          p_subscription_id: string
        }
        Returns: undefined
      }
      undo_inventory_change: { Args: { p_change: string }; Returns: string }
      unregister_device_token: {
        Args: { p_platform: string; p_token: string }
        Returns: undefined
      }
      unsnooze_recommendation: { Args: { p_rec: string }; Returns: undefined }
      update_inventory_metadata: {
        Args: {
          p_brand?: string
          p_category?: string
          p_clear?: string[]
          p_display_name?: string
          p_item: string
          p_primary_vendor?: string
          p_reorder_point?: number
          p_reorder_source?: string
          p_room_id?: string
          p_unit?: string
          p_zone_id?: string
        }
        Returns: undefined
      }
      update_organization_settings: { Args: { p_patch: Json }; Returns: Json }
      update_own_display_name: { Args: { p_name: string }; Returns: string }
      upsert_item_identifier: {
        Args: {
          p_canonical_item: string
          p_identifier_type: Database["public"]["Enums"]["identifier_type_t"]
          p_raw_value: string
          p_source?: string
          p_vendor_id?: string
        }
        Returns: string
      }
      vendor_offers_for_item: {
        Args: { p_item: string; p_org: string }
        Returns: {
          is_default: boolean
          lead_days: number
          pack_size: number
          quoted_at: string
          shipping: number
          trust_score: number
          unit_price: number
          vendor_id: string
          vendor_name: string
        }[]
      }
      write_invoice_capture_v1: { Args: { p_input: Json }; Returns: Json }
      write_invoice_capture_v2: { Args: { p_input: Json }; Returns: Json }
    }
    Enums: {
      audit_action_t:
        | "org_settings_updated"
        | "monitoring_paused"
        | "monitoring_resumed"
        | "ai_cap_changed"
        | "notification_prefs_updated"
        | "team_member_invited"
        | "team_member_removed"
        | "team_role_changed"
        | "camera_added"
        | "camera_deleted"
        | "zone_added"
        | "zone_deleted"
        | "inventory_item_deleted"
        | "bulk_inventory_action"
        | "invoice_uploaded"
        | "review_event_decided"
        | "camera_claim_denied"
        | "camera_claimed_from_discovery"
        | "camera_dismiss_denied"
        | "camera_discovery_dismissed"
        | "insert"
        | "update"
        | "soft_delete"
        | "building_created"
        | "building_renamed"
        | "building_deleted"
        | "room_created"
        | "room_renamed"
        | "room_deleted"
        | "room_moved"
        | "room_camera_set"
        | "request_created"
        | "request_approved"
        | "request_denied"
        | "request_cancelled"
        | "request_sent"
        | "request_received"
        | "ai_model_tier_changed"
        | "camera_agent_revoked"
        | "camera_removed"
      audit_source_t:
        | "chat"
        | "manual"
        | "invoice"
        | "vision"
        | "api"
        | "internal"
      camera_connection_t: "rtsp" | "webcam" | "phone"
      camera_credential_trial_t:
        | "attempted"
        | "failed_auth"
        | "failed_unreachable"
        | "failed_timeout"
      camera_discovery_method_t: "onvif" | "subnet" | "manual"
      camera_event_status_t:
        | "auto_approved"
        | "needs_review"
        | "approved"
        | "rejected"
      camera_status_t: "active" | "paused" | "offline" | "discovered"
      conflict_type_t: "vision_vs_chat" | "vision_vs_vision"
      discrepancy_status_t: "open" | "resolved" | "dismissed"
      discrepancy_type_t: "count_mismatch" | "unlogged_removal" | "ghost_item"
      identifier_type_t:
        | "ndc"
        | "upc"
        | "gtin"
        | "ean"
        | "mpn"
        | "vendor_sku"
        | "custom"
      inventory_change_source_t:
        | "camera"
        | "manual"
        | "purchased"
        | "grant_funded"
        | "vendor_delivery"
        | "internal_transfer"
        | "customer_return"
        | "sample"
        | "return"
        | "kitchen_use"
        | "waste"
        | "transfer"
        | "unknown"
        | "correction"
      invitation_status_t: "pending" | "accepted" | "revoked" | "expired"
      invoice_kind_t: "invoice" | "receipt"
      ocr_status_t: "pending" | "in_progress" | "complete" | "failed"
      onboarding_status_t:
        | "account_created"
        | "org_inferred"
        | "org_created"
        | "vendor_universe_seeded"
        | "first_inventory_added"
        | "first_recommendation_shown"
        | "complete"
      recommendation_kind_t: "exact_match" | "equivalent" | "pack_size"
      recommendation_status_t:
        | "active"
        | "accepted"
        | "dismissed"
        | "snoozed"
        | "expired"
        | "cancelled_item_removed"
        | "cancelled_no_pricing"
        | "purchased"
        | "awaiting_receipt"
        | "received"
        | "reconciled"
      reconcile_status_t: "pending" | "match" | "short" | "over"
      reorder_threshold_status_t:
        | "pending"
        | "accepted"
        | "rejected"
        | "superseded"
      request_status_t:
        | "requested"
        | "approved"
        | "in_transit"
        | "received"
        | "denied"
        | "cancelled"
      retailer_order_status_t:
        | "pending"
        | "placing"
        | "placed"
        | "failed"
        | "cancelled"
      review_status_t: "pending" | "approved" | "rejected"
      transfer_source_t: "manual" | "camera" | "rebalance"
      urgency_level_t: "low" | "medium" | "high" | "critical"
      user_role_t: "owner" | "manager" | "staff"
      vendor_universe_status_t:
        | "pending"
        | "researching"
        | "reviewing"
        | "complete"
      vertical_t:
        | "homeless_shelter"
        | "grocery_store"
        | "pharmacy"
        | "food_bank"
        | "medical_clinic"
        | "restaurant"
        | "other"
        | "nursing_home"
        | "hardware"
        | "nonprofit"
        | "it"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      audit_action_t: [
        "org_settings_updated",
        "monitoring_paused",
        "monitoring_resumed",
        "ai_cap_changed",
        "notification_prefs_updated",
        "team_member_invited",
        "team_member_removed",
        "team_role_changed",
        "camera_added",
        "camera_deleted",
        "zone_added",
        "zone_deleted",
        "inventory_item_deleted",
        "bulk_inventory_action",
        "invoice_uploaded",
        "review_event_decided",
        "camera_claim_denied",
        "camera_claimed_from_discovery",
        "camera_dismiss_denied",
        "camera_discovery_dismissed",
        "insert",
        "update",
        "soft_delete",
        "building_created",
        "building_renamed",
        "building_deleted",
        "room_created",
        "room_renamed",
        "room_deleted",
        "room_moved",
        "room_camera_set",
        "request_created",
        "request_approved",
        "request_denied",
        "request_cancelled",
        "request_sent",
        "request_received",
        "ai_model_tier_changed",
        "camera_agent_revoked",
        "camera_removed",
      ],
      audit_source_t: [
        "chat",
        "manual",
        "invoice",
        "vision",
        "api",
        "internal",
      ],
      camera_connection_t: ["rtsp", "webcam", "phone"],
      camera_credential_trial_t: [
        "attempted",
        "failed_auth",
        "failed_unreachable",
        "failed_timeout",
      ],
      camera_discovery_method_t: ["onvif", "subnet", "manual"],
      camera_event_status_t: [
        "auto_approved",
        "needs_review",
        "approved",
        "rejected",
      ],
      camera_status_t: ["active", "paused", "offline", "discovered"],
      conflict_type_t: ["vision_vs_chat", "vision_vs_vision"],
      discrepancy_status_t: ["open", "resolved", "dismissed"],
      discrepancy_type_t: ["count_mismatch", "unlogged_removal", "ghost_item"],
      identifier_type_t: [
        "ndc",
        "upc",
        "gtin",
        "ean",
        "mpn",
        "vendor_sku",
        "custom",
      ],
      inventory_change_source_t: [
        "camera",
        "manual",
        "purchased",
        "grant_funded",
        "vendor_delivery",
        "internal_transfer",
        "customer_return",
        "sample",
        "return",
        "kitchen_use",
        "waste",
        "transfer",
        "unknown",
        "correction",
      ],
      invitation_status_t: ["pending", "accepted", "revoked", "expired"],
      invoice_kind_t: ["invoice", "receipt"],
      ocr_status_t: ["pending", "in_progress", "complete", "failed"],
      onboarding_status_t: [
        "account_created",
        "org_inferred",
        "org_created",
        "vendor_universe_seeded",
        "first_inventory_added",
        "first_recommendation_shown",
        "complete",
      ],
      recommendation_kind_t: ["exact_match", "equivalent", "pack_size"],
      recommendation_status_t: [
        "active",
        "accepted",
        "dismissed",
        "snoozed",
        "expired",
        "cancelled_item_removed",
        "cancelled_no_pricing",
        "purchased",
        "awaiting_receipt",
        "received",
        "reconciled",
      ],
      reconcile_status_t: ["pending", "match", "short", "over"],
      reorder_threshold_status_t: [
        "pending",
        "accepted",
        "rejected",
        "superseded",
      ],
      request_status_t: [
        "requested",
        "approved",
        "in_transit",
        "received",
        "denied",
        "cancelled",
      ],
      retailer_order_status_t: [
        "pending",
        "placing",
        "placed",
        "failed",
        "cancelled",
      ],
      review_status_t: ["pending", "approved", "rejected"],
      transfer_source_t: ["manual", "camera", "rebalance"],
      urgency_level_t: ["low", "medium", "high", "critical"],
      user_role_t: ["owner", "manager", "staff"],
      vendor_universe_status_t: [
        "pending",
        "researching",
        "reviewing",
        "complete",
      ],
      vertical_t: [
        "homeless_shelter",
        "grocery_store",
        "pharmacy",
        "food_bank",
        "medical_clinic",
        "restaurant",
        "other",
        "nursing_home",
        "hardware",
        "nonprofit",
        "it",
      ],
    },
  },
} as const
