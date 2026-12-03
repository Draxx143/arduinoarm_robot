"""
لانچ فایل تست: مدل بازو رو با joint_state_publisher_gui توی RViz نشون میده
(بدون هاردور واقعی) - برای چک کردن سریع صحت URDF/xacro.

اجرا:
    ros2 launch arm5_description display.launch.py
"""
import os
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration, Command, PathJoinSubstitution
from launch_ros.actions import Node
from launch_ros.substitutions import FindPackageShare
from launch_ros.parameter_descriptions import ParameterValue


def generate_launch_description():
    urdf_path = PathJoinSubstitution(
        [FindPackageShare("arm5_description"), "urdf", "arm5.urdf.xacro"]
    )
    rviz_config_path = PathJoinSubstitution(
        [FindPackageShare("arm5_description"), "rviz", "arm5.rviz"]
    )

    robot_description = {
        "robot_description": ParameterValue(
            Command(["xacro ", urdf_path]), value_type=str
        )
    }

    return LaunchDescription([
        Node(
            package="robot_state_publisher",
            executable="robot_state_publisher",
            name="robot_state_publisher",
            output="screen",
            parameters=[robot_description],
        ),
        Node(
            package="joint_state_publisher_gui",
            executable="joint_state_publisher_gui",
            name="joint_state_publisher_gui",
            output="screen",
        ),
        Node(
            package="rviz2",
            executable="rviz2",
            name="rviz2",
            output="screen",
            arguments=["-d", rviz_config_path],
        ),
    ])
